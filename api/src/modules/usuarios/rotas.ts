// Rotas de usuários (spec 002, T011; plano §2). Só o Administrador (o plugin `acesso` confere sessão, papel,
// Origin e token CSRF ANTES de chegar aqui), só JSON, corpo de até 10 KB, entrada `.strict()` e saída com
// lista fechada de campos (nunca hash, contagem de erros, pausa nem quem convidou). `{id}` é sempre um
// identificador válido (400 se não for); excluído responde 404 em tudo.
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { ErroNaoAutenticado } from "../../shared/erros.js";
import type { ServicoDeUsuarios } from "./servico.js";
import { SITUACOES_DA_LISTA, type UsuarioDaLista } from "./usuarios.repositorio.js";
import { esquemaDoEmail, esquemaDoNome, esquemaDoPapel } from "./validacao.js";

const LIMITE_DO_CORPO = 10 * 1024;

const esquemaDoUsuario = z.object({
  id: z.string(),
  nome: z.string(),
  email: z.string(),
  papel: z.enum(["admin", "editor"]),
  situacao: z.enum(SITUACOES_DA_LISTA as [string, ...string[]]),
  ultimoAcesso: z.string().nullable(),
  criadoEm: z.string(),
});
const esquemaDoConvite = z.object({ emailEnviado: z.boolean(), link: z.string() });

const saida = (usuario: UsuarioDaLista) => ({
  id: usuario.id,
  nome: usuario.nome,
  email: usuario.email,
  papel: usuario.papel,
  situacao: usuario.situacao,
  ultimoAcesso: usuario.ultimoAcesso?.toISOString() ?? null,
  criadoEm: usuario.criadoEm.toISOString(),
});

const parametros = z.strictObject({ id: z.uuid({ error: "Identificador inválido." }) });
const corpoVazio = z.strictObject({}).nullish();

/** Quem faz a ação: a pessoa da sessão (o plugin `acesso` já garantiu que ela existe e é Administrador). */
function quemAge(pedido: FastifyRequest): { por: string; ip: string } {
  const autenticacao = pedido.autenticacao;
  if (!autenticacao) throw new ErroNaoAutenticado();
  return { por: autenticacao.usuario.id, ip: pedido.ip };
}

export function registrarRotasDeUsuarios(app: FastifyInstance, { usuarios }: { usuarios: ServicoDeUsuarios }): void {
  const rotas = app.withTypeProvider<ZodTypeProvider>();
  const comum = { bodyLimit: LIMITE_DO_CORPO, config: { acesso: "admin" as const } };

  rotas.get(
    "/api/admin/usuarios",
    {
      ...comum,
      schema: {
        querystring: z.strictObject({
          pagina: z.coerce.number().int().min(1).max(1000).default(1),
          situacao: z.enum(SITUACOES_DA_LISTA as [string, ...string[]]).optional(),
        }),
        response: { 200: z.object({ itens: z.array(esquemaDoUsuario), total: z.number(), pagina: z.number() }) },
      },
    },
    async (pedido) => {
      const { itens, total, pagina } = await usuarios.listar({
        pagina: pedido.query.pagina,
        ...(pedido.query.situacao && { situacao: pedido.query.situacao as UsuarioDaLista["situacao"] }),
      });
      return { itens: itens.map(saida), total, pagina };
    },
  );

  rotas.post(
    "/api/admin/usuarios",
    {
      ...comum,
      schema: {
        body: z.strictObject({ nome: esquemaDoNome, email: esquemaDoEmail, papel: esquemaDoPapel }),
        response: { 201: z.object({ usuario: esquemaDoUsuario, convite: esquemaDoConvite }) },
      },
    },
    async (pedido, resposta) => {
      const { usuario, convite } = await usuarios.convidar({ ...pedido.body, ...quemAge(pedido) });
      void resposta.code(201);
      return { usuario: saida(usuario), convite };
    },
  );

  rotas.put(
    "/api/admin/usuarios/:id",
    {
      ...comum,
      schema: {
        params: parametros,
        body: z
          .strictObject({ nome: esquemaDoNome.optional(), papel: esquemaDoPapel.optional() })
          .refine((corpo) => corpo.nome !== undefined || corpo.papel !== undefined, {
            error: "Informe o nome ou o papel.",
          }),
        response: { 200: z.object({ usuario: esquemaDoUsuario }) },
      },
    },
    async (pedido) => {
      const { usuario } = await usuarios.editar({
        id: pedido.params.id,
        ...quemAge(pedido),
        ...(pedido.body.nome !== undefined && { nome: pedido.body.nome }),
        ...(pedido.body.papel !== undefined && { papel: pedido.body.papel }),
      });
      return { usuario: saida(usuario) };
    },
  );

  rotas.delete(
    "/api/admin/usuarios/:id",
    {
      ...comum,
      schema: {
        params: parametros,
        // O servidor também confere o EXCLUIR (o serviço): a tela não é a única barreira.
        body: z.strictObject({ confirmacao: z.literal("EXCLUIR", { error: "Digite EXCLUIR para confirmar." }) }),
        response: { 204: z.null() },
      },
    },
    async (pedido, resposta) => {
      await usuarios.excluir({ id: pedido.params.id, confirmacao: pedido.body.confirmacao, ...quemAge(pedido) });
      return resposta.code(204).send(null);
    },
  );

  rotas.post(
    "/api/admin/usuarios/:id/reenviar-convite",
    {
      ...comum,
      schema: { params: parametros, body: corpoVazio, response: { 200: z.object({ convite: esquemaDoConvite }) } },
    },
    (pedido) => usuarios.reenviarConvite({ id: pedido.params.id, ...quemAge(pedido) }),
  );

  rotas.post(
    "/api/admin/usuarios/:id/desativar",
    {
      ...comum,
      schema: { params: parametros, body: corpoVazio, response: { 200: z.object({ usuario: esquemaDoUsuario }) } },
    },
    async (pedido) => ({
      usuario: saida((await usuarios.desativar({ id: pedido.params.id, ...quemAge(pedido) })).usuario),
    }),
  );

  rotas.post(
    "/api/admin/usuarios/:id/reativar",
    {
      ...comum,
      schema: { params: parametros, body: corpoVazio, response: { 200: z.object({ usuario: esquemaDoUsuario }) } },
    },
    async (pedido) => ({
      usuario: saida((await usuarios.reativar({ id: pedido.params.id, ...quemAge(pedido) })).usuario),
    }),
  );

  rotas.post(
    "/api/admin/usuarios/:id/desbloquear",
    {
      ...comum,
      schema: {
        params: parametros,
        body: z.strictObject({ enviarLinkDeSenha: z.boolean().optional() }).nullish(),
        response: { 200: z.object({ usuario: esquemaDoUsuario }) },
      },
    },
    async (pedido) => {
      const { usuario } = await usuarios.desbloquear({
        id: pedido.params.id,
        enviarLinkDeSenha: pedido.body?.enviarLinkDeSenha ?? false,
        ...quemAge(pedido),
      });
      return { usuario: saida(usuario) };
    },
  );
}

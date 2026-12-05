// Rotas de "Minha conta" e da confirmação da troca de e-mail (spec 002, T012; plano §2). Qualquer papel logado
// entra em /minha-conta (o plugin `acesso` confere sessão, Origin e token CSRF ANTES de chegar aqui). Só JSON,
// corpo de até 10 KB, entrada `.strict()` (nada de `papel`, `situacao` nem `email` direto) e saída com lista
// fechada de campos. A confirmação da troca é pública: o link vem do e-mail novo e só a Origin é conferida.
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { ConfiguracaoDeAcesso } from "../../config/env.js";
import { chaveDoIp } from "../../plugins/seguranca.js";
import { ErroNaoAutenticado } from "../../shared/erros.js";
import { LIMITE_DA_SENHA } from "../auth/senha.js";
import { NOME_DO_COOKIE, opcoesParaApagarOCookie } from "../auth/sessoes.js";
import { esquemaDoEmail, esquemaDoNome } from "../usuarios/validacao.js";
import type { ServicoDeMinhaConta, MinhaConta } from "./servico.js";

const LIMITE_DO_CORPO = 10 * 1024;
const QUINZE_MINUTOS = "15 minutes";

const esquemaDoUsuario = z.object({
  id: z.string(),
  nome: z.string(),
  email: z.string(),
  papel: z.enum(["admin", "editor"]),
  situacao: z.literal("ativo"),
  ultimoAcesso: z.string().nullable(),
  criadoEm: z.string(),
});

const saida = (usuario: MinhaConta["usuario"]) => ({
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
const senhaDoCorpo = z.string().min(1).max(LIMITE_DA_SENHA);

/** O corpo pede a troca de e-mail? Só se lê no preHandler, quando o Zod já validou o corpo (um objeto). */
const pedeTrocaDeEmail = (corpo: unknown) => (corpo as { emailNovo?: string }).emailNovo !== undefined;

/** Quem faz a ação e em que sessão (o plugin `acesso` já garantiu que há sessão válida). */
function quemAge(pedido: FastifyRequest) {
  const autenticacao = pedido.autenticacao;
  if (!autenticacao) throw new ErroNaoAutenticado();
  return {
    usuarioId: autenticacao.usuario.id,
    sessaoId: autenticacao.sessao.id,
    ip: pedido.ip,
    requisicaoId: pedido.id,
  };
}

export function registrarRotasDeMinhaConta(
  app: FastifyInstance,
  {
    minhaConta,
    configuracao,
  }: { minhaConta: ServicoDeMinhaConta; configuracao: Pick<ConfiguracaoDeAcesso, "limiteAcessoPorIp"> },
): void {
  const rotas = app.withTypeProvider<ZodTypeProvider>();
  const logado = { bodyLimit: LIMITE_DO_CORPO, config: { acesso: "logado" as const } };
  // O limite por IP das rotas de acesso (RN22, CA5.3), antes de qualquer hash. Também em trocar a senha e pedir a
  // troca de e-mail, que conferem a senha atual: com a senha certa, uma pessoa sozinha ocupava o teto global de
  // hashes (review-gate C).
  const limiteDeAcesso = {
    max: configuracao.limiteAcessoPorIp,
    timeWindow: QUINZE_MINUTOS,
    keyGenerator: (pedido: { ip: string }) => chaveDoIp(pedido.ip),
  };
  const logadoComLimite = { ...logado, config: { ...logado.config, rateLimit: limiteDeAcesso } };
  // Em PUT /minha-conta, só o pedido de troca de e-mail calcula hash (confere a senha atual): trocar só o nome não
  // conta nem é barrado. Por isso o limite roda no preHandler, com o corpo já validado (ainda antes do hash).
  // Aqui o allowList global (LIMITE_IGNORAR_IPS, só da medição de performance) não vale: fica mais restrito.
  const limiteDaTrocaDeEmail = {
    ...limiteDeAcesso,
    hook: "preHandler" as const,
    allowList: (pedido: FastifyRequest) => !pedeTrocaDeEmail(pedido.body),
  };

  rotas.get(
    "/api/admin/minha-conta",
    {
      ...logado,
      schema: {
        response: {
          200: z.object({ usuario: esquemaDoUsuario, csrfToken: z.string(), emailPendente: z.string().optional() }),
        },
      },
    },
    async (pedido) => {
      const conta = await minhaConta.ver(quemAge(pedido));
      return { usuario: saida(conta.usuario), csrfToken: conta.csrfToken, emailPendente: conta.emailPendente };
    },
  );

  rotas.put(
    "/api/admin/minha-conta",
    {
      ...logado,
      config: { ...logado.config, rateLimit: limiteDaTrocaDeEmail },
      schema: {
        body: z
          .strictObject({
            nome: esquemaDoNome.optional(),
            emailNovo: esquemaDoEmail.optional(),
            senhaAtual: senhaDoCorpo.optional(),
          })
          .refine((corpo) => corpo.nome !== undefined || corpo.emailNovo !== undefined, {
            error: "Informe o nome ou o e-mail novo.",
          }),
        response: { 200: z.object({ usuario: esquemaDoUsuario, emailPendente: z.string().optional() }) },
      },
    },
    async (pedido) => {
      const { nome, emailNovo, senhaAtual } = pedido.body;
      const { usuario, emailPendente } = await minhaConta.editar({
        ...quemAge(pedido),
        ...(nome !== undefined && { nome }),
        ...(emailNovo !== undefined && { emailNovo }),
        ...(senhaAtual !== undefined && { senhaAtual }),
      });
      return { usuario: saida(usuario), emailPendente };
    },
  );

  rotas.put(
    "/api/admin/minha-conta/senha",
    {
      ...logadoComLimite,
      schema: {
        body: z.strictObject({ senhaAtual: senhaDoCorpo, senhaNova: senhaDoCorpo }),
        response: { 204: z.null() },
      },
    },
    async (pedido, resposta) => {
      await minhaConta.trocarSenha({ ...pedido.body, ...quemAge(pedido) });
      return resposta.code(204).send(null);
    },
  );

  rotas.get(
    "/api/admin/minha-conta/sessoes",
    {
      ...logado,
      schema: {
        response: {
          200: z.array(
            z.object({
              id: z.string(),
              navegador: z.string(),
              sistema: z.string(),
              ultimoUso: z.string(),
              atual: z.boolean(),
            }),
          ),
        },
      },
    },
    async (pedido) => {
      const lista = await minhaConta.listarSessoes(quemAge(pedido));
      return lista.map((s) => ({
        id: s.id,
        navegador: s.navegador,
        sistema: s.sistema,
        ultimoUso: s.ultimoUso.toISOString(),
        atual: s.atual,
      }));
    },
  );

  rotas.delete(
    "/api/admin/minha-conta/sessoes/:id",
    { ...logado, schema: { params: parametros, body: corpoVazio, response: { 204: z.null() } } },
    async (pedido, resposta) => {
      const quem = quemAge(pedido);
      await minhaConta.desconectarSessao({ ...quem, id: pedido.params.id });
      // Se foi a sessão em uso, o cookie deste navegador não serve mais: limpa.
      if (pedido.params.id === quem.sessaoId) void resposta.clearCookie(NOME_DO_COOKIE, opcoesParaApagarOCookie());
      return resposta.code(204).send(null);
    },
  );

  rotas.delete(
    "/api/admin/minha-conta/sessoes",
    { ...logado, schema: { body: corpoVazio, response: { 204: z.null() } } },
    async (pedido, resposta) => {
      await minhaConta.sairDeTodosOsOutros(quemAge(pedido));
      return resposta.code(204).send(null);
    },
  );

  // Pública: o link vem do e-mail NOVO, sem sessão. Só a Origin é conferida; limite por IP antes de tudo.
  rotas.post(
    "/api/admin/confirmar-troca-email",
    {
      bodyLimit: LIMITE_DO_CORPO,
      config: {
        acesso: "publico",
        rateLimit: limiteDeAcesso,
      },
      schema: { body: z.strictObject({ token: z.string().min(1).max(64) }), response: { 204: z.null() } },
    },
    async (pedido, resposta) => {
      const { "__Host-sessao": cookie } = pedido.cookies;
      const { encerrouEsteNavegador } = await minhaConta.confirmarTrocaDeEmail({
        token: pedido.body.token,
        ...(cookie && { cookie }),
        ip: pedido.ip,
        requisicaoId: pedido.id,
      });
      // Todas as sessões da pessoa caíram: se o cookie deste navegador era de uma delas, não serve mais. O de outra
      // pessoa fica.
      if (encerrouEsteNavegador) void resposta.clearCookie(NOME_DO_COOKIE, opcoesParaApagarOCookie());
      return resposta.code(204).send(null);
    },
  );
}

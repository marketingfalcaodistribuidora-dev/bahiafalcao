// Rotas de login e logout (spec 002, T009; plano §2). Todas sob /api/admin, só JSON, corpo de até 10 KB,
// entrada `.strict()` e saída por schema. O acesso (Origin, papel, sessão) é conferido pelo plugin `acesso`
// ANTES de chegar aqui; o limite por IP vale antes de qualquer hash.
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { ConfiguracaoDeAcesso } from "../../config/env.js";
import type { PrismaClient } from "../../generated/prisma/client.js";
import { LIMITE_DA_SENHA } from "./senha.js";
import type { ServicoDeLogin, UsuarioLogado } from "./login.js";
import { NOME_DO_COOKIE, opcoesDoCookie, opcoesParaApagarOCookie } from "./sessoes.js";
import { hashDoToken } from "./tokens.js";

const LIMITE_DO_CORPO = 10 * 1024;
const QUINZE_MINUTOS = "15 minutes";
const FORMATO_DO_TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** A pessoa como a API a mostra: lista fechada de campos (RN26). */
export const esquemaDoUsuario = z.object({
  id: z.string(),
  nome: z.string(),
  email: z.string(),
  papel: z.enum(["admin", "editor"]),
  situacao: z.literal("ativo"),
  ultimoAcesso: z.string().nullable(),
  criadoEm: z.string(),
});

export const paraSaida = (usuario: UsuarioLogado) => ({
  id: usuario.id,
  nome: usuario.nome,
  email: usuario.email,
  papel: usuario.papel,
  situacao: usuario.situacao,
  ultimoAcesso: usuario.ultimoAcesso.toISOString(),
  criadoEm: usuario.criadoEm.toISOString(),
});

const corpoDoLogin = z.strictObject({
  email: z.string().trim().min(1).max(254),
  senha: z.string().min(1).max(LIMITE_DA_SENHA),
  manterConectado: z.boolean().optional(),
});

export function registrarRotasDeAuth(
  app: FastifyInstance,
  {
    login,
    banco,
    configuracao,
  }: { login: ServicoDeLogin; banco: PrismaClient; configuracao: Pick<ConfiguracaoDeAcesso, "limiteAcessoPorIp"> },
): void {
  const rotas = app.withTypeProvider<ZodTypeProvider>();
  const limiteDeAcesso = { max: configuracao.limiteAcessoPorIp, timeWindow: QUINZE_MINUTOS };

  rotas.post(
    "/api/admin/login",
    {
      bodyLimit: LIMITE_DO_CORPO,
      config: { acesso: "publico", rateLimit: limiteDeAcesso },
      schema: {
        body: corpoDoLogin,
        response: { 200: z.object({ usuario: esquemaDoUsuario, csrfToken: z.string() }) },
      },
    },
    async (pedido, resposta) => {
      const { "__Host-sessao": cookieAntigo } = pedido.cookies;
      const resultado = await login.entrar({
        email: pedido.body.email,
        senha: pedido.body.senha,
        manterConectado: pedido.body.manterConectado ?? false,
        ip: pedido.ip,
        userAgent: pedido.headers["user-agent"],
        requisicaoId: pedido.id,
        ...(cookieAntigo && { cookieAntigo }),
      });
      void resposta.setCookie(
        NOME_DO_COOKIE,
        resultado.token,
        opcoesDoCookie({
          lembrar: resultado.sessao.lembrar,
          expiraEm: resultado.sessao.expiraEm,
          agora: resultado.usuario.ultimoAcesso,
        }),
      );
      return { usuario: paraSaida(resultado.usuario), csrfToken: resultado.csrfToken };
    },
  );

  rotas.post(
    "/api/admin/logout",
    {
      bodyLimit: LIMITE_DO_CORPO,
      config: { acesso: "publico" },
      schema: { response: { 204: z.null() } },
    },
    async (pedido, resposta) => {
      const { "__Host-sessao": cookie } = pedido.cookies;
      // Só a sessão deste cookie. Sair é sempre possível: sem cookie, ou com um que não existe, é 204 igual.
      if (cookie && FORMATO_DO_TOKEN.test(cookie)) {
        await banco.sessao.deleteMany({ where: { tokenHash: hashDoToken(cookie) } });
      }
      void resposta.clearCookie(NOME_DO_COOKIE, opcoesParaApagarOCookie());
      return resposta.code(204).send(null);
    },
  );
}

// Rotas de login, logout, aceitar convite, esqueci a senha e redefinir senha (spec 002, T009 e T010; plano §2). Todas sob /api/admin, só JSON, corpo de até 10 KB,
// entrada `.strict()` e saída por schema. O acesso (Origin, papel, sessão) é conferido pelo plugin `acesso`
// ANTES de chegar aqui; o limite por IP vale antes de qualquer hash.
import type { FastifyInstance, FastifyReply } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { ConfiguracaoDeAcesso } from "../../config/env.js";
import { LIMITE_DA_SENHA } from "./senha.js";
import type { ServicoDeCredenciais } from "./credenciais.js";
import type { ResultadoDoLogin, ServicoDeLogin } from "./login.js";
import {
  LIMITE_DO_CORPO,
  corpoVazio,
  esquemaDoUsuarioAtivo,
  limiteDeAcessoPorIp,
  pessoaParaSaida,
} from "./rotas-comuns.js";
import { NOME_DO_COOKIE, opcoesDoCookie, opcoesParaApagarOCookie } from "./sessoes.js";

const corpoDoLogin = z.strictObject({
  email: z.string().trim().min(1).max(254),
  senha: z.string().min(1).max(LIMITE_DA_SENHA),
  manterConectado: z.boolean().optional(),
});

/** O corpo das rotas que consomem um link: o token só tem o tamanho limitado aqui (o formato é conferido depois). */
const corpoComLink = {
  token: z.string().min(1).max(64),
  senha: z.string().min(1).max(LIMITE_DA_SENHA),
};
const corpoDeRedefinir = z.strictObject(corpoComLink);
const corpoDeAceitar = z.strictObject({ ...corpoComLink, manterConectado: z.boolean().optional() });
const corpoDeEsqueci = z.strictObject({ email: z.string().trim().min(1).max(254) });

/** A resposta de quem acabou de entrar (login, aceitar convite, redefinir): a pessoa e o token CSRF. */
const esquemaDeEntrada = z.object({ usuario: esquemaDoUsuarioAtivo, csrfToken: z.string() });

/** Abre a sessão no navegador: o cookie (de sessão, ou com Max-Age no "Manter conectado") e o corpo da resposta. */
function abrirSessao(resposta: FastifyReply, resultado: ResultadoDoLogin) {
  void resposta.setCookie(
    NOME_DO_COOKIE,
    resultado.token,
    opcoesDoCookie({
      lembrar: resultado.sessao.lembrar,
      expiraEm: resultado.sessao.expiraEm,
      agora: resultado.usuario.ultimoAcesso,
    }),
  );
  return { usuario: pessoaParaSaida(resultado.usuario), csrfToken: resultado.csrfToken };
}

export function registrarRotasDeAuth(
  app: FastifyInstance,
  {
    login,
    credenciais,
    configuracao,
  }: {
    login: ServicoDeLogin;
    credenciais: ServicoDeCredenciais;
    configuracao: Pick<ConfiguracaoDeAcesso, "limiteAcessoPorIp">;
  },
): void {
  const rotas = app.withTypeProvider<ZodTypeProvider>();
  const limiteDeAcesso = limiteDeAcessoPorIp(configuracao.limiteAcessoPorIp);

  rotas.post(
    "/api/admin/login",
    {
      bodyLimit: LIMITE_DO_CORPO,
      config: { acesso: "publico", rateLimit: limiteDeAcesso },
      schema: {
        body: corpoDoLogin,
        response: { 200: esquemaDeEntrada },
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
      return abrirSessao(resposta, resultado);
    },
  );

  // "Esqueci a senha": 202 SEMPRE, igual para e-mail que existe e que não existe, e ANTES de qualquer trabalho
  // (consulta, token e e-mail rodam depois, pela fila). Limite por IP; o de 3 por hora por e-mail é do serviço.
  rotas.post(
    "/api/admin/esqueci-senha",
    {
      bodyLimit: LIMITE_DO_CORPO,
      config: { acesso: "publico", rateLimit: limiteDeAcesso },
      schema: { body: corpoDeEsqueci, response: { 202: z.object({ mensagem: z.string() }) } },
    },
    (pedido, resposta) => {
      credenciais.esqueciSenha({ email: pedido.body.email, ip: pedido.ip, requisicaoId: pedido.id });
      void resposta.code(202);
      return { mensagem: "Se o e-mail estiver cadastrado, enviamos um link para criar uma nova senha." };
    },
  );

  rotas.post(
    "/api/admin/redefinir-senha",
    {
      bodyLimit: LIMITE_DO_CORPO,
      config: { acesso: "publico", rateLimit: limiteDeAcesso },
      schema: { body: corpoDeRedefinir, response: { 200: esquemaDeEntrada } },
    },
    async (pedido, resposta) => {
      const { "__Host-sessao": cookieAntigo } = pedido.cookies;
      const resultado = await credenciais.redefinirSenha({
        token: pedido.body.token,
        senha: pedido.body.senha,
        manterConectado: false,
        ip: pedido.ip,
        userAgent: pedido.headers["user-agent"],
        requisicaoId: pedido.id,
        ...(cookieAntigo && { cookieAntigo }),
      });
      return abrirSessao(resposta, resultado);
    },
  );

  rotas.post(
    "/api/admin/aceitar-convite",
    {
      bodyLimit: LIMITE_DO_CORPO,
      config: { acesso: "publico", rateLimit: limiteDeAcesso },
      schema: { body: corpoDeAceitar, response: { 200: esquemaDeEntrada } },
    },
    async (pedido, resposta) => {
      const { "__Host-sessao": cookieAntigo } = pedido.cookies;
      const resultado = await credenciais.aceitarConvite({
        token: pedido.body.token,
        senha: pedido.body.senha,
        manterConectado: pedido.body.manterConectado ?? false,
        ip: pedido.ip,
        userAgent: pedido.headers["user-agent"],
        requisicaoId: pedido.id,
        ...(cookieAntigo && { cookieAntigo }),
      });
      return abrirSessao(resposta, resultado);
    },
  );

  rotas.post(
    "/api/admin/logout",
    {
      bodyLimit: LIMITE_DO_CORPO,
      config: { acesso: "publico" },
      schema: { body: corpoVazio, response: { 204: z.null() } },
    },
    async (pedido, resposta) => {
      const { "__Host-sessao": cookie } = pedido.cookies;
      // Só a sessão deste cookie. Sair é sempre possível: sem cookie, ou com um que não existe, é 204 igual.
      await login.sair(cookie);
      void resposta.clearCookie(NOME_DO_COOKIE, opcoesParaApagarOCookie());
      return resposta.code(204).send(null);
    },
  );
}

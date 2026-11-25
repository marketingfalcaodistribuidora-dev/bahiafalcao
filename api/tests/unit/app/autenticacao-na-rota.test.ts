// Autenticação e papéis no plugin `acesso` (spec 002, T008; RN5, RN21; CA3.1, CA3.2, CA3.4, CA3.5,
// CA3.6, CA3.12, CA6.4, CA7.11), sem banco: o autenticador entra falso. Aqui se prova a ORDEM e a
// forma das respostas; o autenticador de verdade (uma consulta só, usuário desativado, papel novo)
// é provado contra o PostgreSQL em tests/integration/auth/autenticacao.test.ts.
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { Autenticacao } from "../../../src/modules/auth/autenticacao.js";
import { derivarSubchaves, gerarTokenCsrf } from "../../../src/plugins/csrf.js";
import { appDeTeste, configuracaoDeTeste } from "./apoio-app.js";

let app: FastifyInstance | undefined;
let log: () => string = () => "";
afterEach(() => app?.close());

const ORIGEM = "https://admin.exemplo.com.br";
const ACESSO = { ...configuracaoDeTeste().acesso, origensDaAdmin: [ORIGEM] };
const CHAVE_CSRF = derivarSubchaves(ACESSO.segredo).csrf;

const sessaoDe = (id: string, papel: "admin" | "editor"): Autenticacao => ({
  sessao: {
    id,
    lembrar: false,
    expiraEm: new Date("2026-11-25T00:00:00Z"),
    limiteEm: new Date("2027-02-22T00:00:00Z"),
  },
  usuario: { id: `usuario-${id}`, nome: "Ana", email: "ana@exemplo.com", papel },
});

/** Cookies de teste: o valor do cookie é a chave nesta tabela. */
const SESSOES: Record<string, Autenticacao> = {
  "token-editor": sessaoDe("s-editor", "editor"),
  "token-admin": sessaoDe("s-admin", "admin"),
};

const RESPOSTA = { 200: z.object({ ok: z.boolean() }) };
const cookieDe = (token: string) => ({ cookie: `__Host-sessao=${token}` });
const csrfDe = (sessaoId: string) => ({ "x-csrf-token": gerarTokenCsrf(CHAVE_CSRF, sessaoId) });

async function montar() {
  const autenticar = vi.fn((token: string) => Promise.resolve(SESSOES[token] ?? null));
  const montada = await appDeTeste({ acesso: ACESSO }, { autenticar });
  app = montada.app;
  log = montada.log;
  const aberta = { config: { acesso: "publico" as const }, schema: { response: RESPOSTA } };
  const logado = { config: { acesso: "logado" as const }, schema: { response: RESPOSTA } };
  const editor = { config: { acesso: "editor" as const }, schema: { response: RESPOSTA } };
  const admin = { config: { acesso: "admin" as const }, schema: { response: RESPOSTA } };
  const comCorpo = {
    config: { acesso: "admin" as const },
    schema: { body: z.object({ nome: z.string().min(1) }).strict(), response: RESPOSTA },
  };
  app.get("/t/publica", aberta, () => ({ ok: true }));
  app.post("/t/publica", aberta, () => ({ ok: true }));
  app.get("/t/logado", logado, () => ({ ok: true }));
  app.get("/t/editor", editor, () => ({ ok: true }));
  app.get("/t/admin", admin, () => ({ ok: true }));
  app.post("/t/admin", comCorpo, () => ({ ok: true }));
  app.get("/t/quem", logado, (pedido) => ({ ok: pedido.autenticacao?.usuario.id === "usuario-s-admin" }));
  app.get("/t/ip", aberta, (pedido) => ({ ok: pedido.ip === "127.0.0.1" }));
  return { app, autenticar, log: () => log() };
}

describe("sem sessão (CA3.1, CA3.4)", () => {
  it("sem cookie: 401 nao_autenticado, e nem consulta o autenticador", async () => {
    const { app, autenticar } = await montar();

    const resposta = await app.inject({ method: "GET", url: "/t/logado" });

    expect(resposta.statusCode).toBe(401);
    expect(resposta.json()).toMatchObject({ erro: "nao_autenticado" });
    expect(autenticar).not.toHaveBeenCalled();
  });

  it("com cookie que não vale (vencida, apagada, de pessoa desativada): 401 sessao_expirada", async () => {
    const { app } = await montar();

    const resposta = await app.inject({ method: "GET", url: "/t/logado", headers: cookieDe("token-que-nao-vale") });

    expect(resposta.statusCode).toBe(401);
    expect(resposta.json()).toMatchObject({ erro: "sessao_expirada" });
  });

  it("o 401 traz os cabeçalhos de segurança e o x-request-id", async () => {
    const { app } = await montar();

    const resposta = await app.inject({ method: "GET", url: "/t/logado" });

    expect(resposta.headers["x-content-type-options"]).toBe("nosniff");
    expect(resposta.headers["x-request-id"]).toBeDefined();
  });

  it("rota pública nunca consulta o autenticador, mesmo com cookie", async () => {
    const { app, autenticar } = await montar();

    const resposta = await app.inject({ method: "GET", url: "/t/publica", headers: cookieDe("token-admin") });

    expect(resposta.statusCode).toBe(200);
    expect(autenticar).not.toHaveBeenCalled();
  });
});

describe("papéis (CA3.2, CA3.5)", () => {
  it("quem está logado, de qualquer papel, entra na rota 'logado' e a rota enxerga a pessoa", async () => {
    const { app } = await montar();

    const editor = await app.inject({ method: "GET", url: "/t/logado", headers: cookieDe("token-editor") });
    const admin = await app.inject({ method: "GET", url: "/t/quem", headers: cookieDe("token-admin") });

    expect(editor.statusCode).toBe(200);
    expect(admin.json()).toEqual({ ok: true });
  });

  it("o editor entra na rota de editor e NÃO na de administrador: 403 sem_permissao", async () => {
    const { app } = await montar();

    const naDeEditor = await app.inject({ method: "GET", url: "/t/editor", headers: cookieDe("token-editor") });
    const naDeAdmin = await app.inject({ method: "GET", url: "/t/admin", headers: cookieDe("token-editor") });

    expect(naDeEditor.statusCode).toBe(200);
    expect(naDeAdmin.statusCode).toBe(403);
    expect(naDeAdmin.json()).toMatchObject({ erro: "sem_permissao" });
  });

  it("o administrador entra em tudo", async () => {
    const { app } = await montar();

    for (const url of ["/t/logado", "/t/editor", "/t/admin"]) {
      const resposta = await app.inject({ method: "GET", url, headers: cookieDe("token-admin") });
      expect(resposta.statusCode).toBe(200);
    }
  });

  it("o papel vem do autenticador a cada requisição (papel novo vale na próxima, CA3.5)", async () => {
    const { app, autenticar } = await montar();
    const antes = await app.inject({ method: "GET", url: "/t/admin", headers: cookieDe("token-editor") });
    autenticar.mockResolvedValueOnce(sessaoDe("s-editor", "admin"));

    const depois = await app.inject({ method: "GET", url: "/t/admin", headers: cookieDe("token-editor") });

    expect(antes.statusCode).toBe(403);
    expect(depois.statusCode).toBe(200);
  });
});

describe("Origin e CSRF (RN21, CA3.6)", () => {
  it("rota pública de escrita: sem Origin nem Referer, 403 csrf_invalido", async () => {
    const { app } = await montar();

    const resposta = await app.inject({ method: "POST", url: "/t/publica" });

    expect(resposta.statusCode).toBe(403);
    expect(resposta.json()).toMatchObject({ erro: "csrf_invalido" });
  });

  it("rota pública de escrita: com a Origin certa passa, SEM precisar de token", async () => {
    const { app } = await montar();

    const resposta = await app.inject({ method: "POST", url: "/t/publica", headers: { origin: ORIGEM } });

    expect(resposta.statusCode).toBe(200);
  });

  it("rota pública de escrita: Origin de fora, 403", async () => {
    const { app } = await montar();

    const resposta = await app.inject({
      method: "POST",
      url: "/t/publica",
      headers: { origin: "https://evil.example" },
    });

    expect(resposta.statusCode).toBe(403);
  });

  it("rota pública de leitura não confere Origin", async () => {
    const { app } = await montar();

    const resposta = await app.inject({ method: "GET", url: "/t/publica" });

    expect(resposta.statusCode).toBe(200);
  });

  it("rota autenticada de escrita: Origin certa mas sem token, 403 csrf_invalido", async () => {
    const { app } = await montar();

    const resposta = await app.inject({
      method: "POST",
      url: "/t/admin",
      headers: { ...cookieDe("token-admin"), origin: ORIGEM },
      payload: { nome: "x" },
    });

    expect(resposta.statusCode).toBe(403);
    expect(resposta.json()).toMatchObject({ erro: "csrf_invalido" });
  });

  it("rota autenticada de escrita: token de OUTRA sessão, 403", async () => {
    const { app } = await montar();

    const resposta = await app.inject({
      method: "POST",
      url: "/t/admin",
      headers: { ...cookieDe("token-admin"), origin: ORIGEM, ...csrfDe("s-editor") },
      payload: { nome: "x" },
    });

    expect(resposta.statusCode).toBe(403);
  });

  it("rota autenticada de escrita: token certo mas Origin de fora, 403", async () => {
    const { app } = await montar();

    const resposta = await app.inject({
      method: "POST",
      url: "/t/admin",
      headers: { ...cookieDe("token-admin"), origin: "https://evil.example", ...csrfDe("s-admin") },
      payload: { nome: "x" },
    });

    expect(resposta.statusCode).toBe(403);
  });

  it("rota autenticada de escrita: Origin e token certos passam", async () => {
    const { app } = await montar();

    const resposta = await app.inject({
      method: "POST",
      url: "/t/admin",
      headers: { ...cookieDe("token-admin"), origin: ORIGEM, ...csrfDe("s-admin") },
      payload: { nome: "x" },
    });

    expect(resposta.statusCode).toBe(200);
  });

  it("rota autenticada de leitura não pede token", async () => {
    const { app } = await montar();

    const resposta = await app.inject({ method: "GET", url: "/t/admin", headers: cookieDe("token-admin") });

    expect(resposta.statusCode).toBe(200);
  });
});

describe("a ordem das respostas com mais de um problema (CA3.12)", () => {
  /** Um pedido com TODOS os defeitos, e um defeito a menos a cada passo. */
  const pedido = (cabecalhos: Record<string, string>, payload: unknown) => ({
    method: "POST" as const,
    url: "/t/admin",
    headers: cabecalhos,
    payload: payload as object,
  });

  it("1º 401: sem sessão, mesmo com origem errada, sem token e corpo inválido", async () => {
    const { app } = await montar();

    const resposta = await app.inject(pedido({ origin: "https://evil.example" }, { errado: true }));

    expect(resposta.statusCode).toBe(401);
  });

  it("2º 403 de papel: sessão de editor numa rota de administrador, com origem errada e corpo inválido", async () => {
    const { app } = await montar();

    const resposta = await app.inject(pedido({ ...cookieDe("token-editor"), origin: "https://evil.example" }, {}));

    expect(resposta.statusCode).toBe(403);
    expect(resposta.json()).toMatchObject({ erro: "sem_permissao" });
  });

  it("3º 403 de origem e token: papel certo, mas sem token e com corpo inválido", async () => {
    const { app } = await montar();

    const resposta = await app.inject(pedido({ ...cookieDe("token-admin"), origin: ORIGEM }, {}));

    expect(resposta.statusCode).toBe(403);
    expect(resposta.json()).toMatchObject({ erro: "csrf_invalido" });
  });

  it("4º 400: tudo certo menos o corpo", async () => {
    const { app } = await montar();

    const resposta = await app.inject(
      pedido({ ...cookieDe("token-admin"), origin: ORIGEM, ...csrfDe("s-admin") }, { nome: "" }),
    );

    expect(resposta.statusCode).toBe(400);
    expect(resposta.json()).toMatchObject({ erro: "validacao" });
  });
});

describe("banco fora do ar (CA6.4)", () => {
  it("se o autenticador não consegue falar com o banco, 503 indisponivel, sem detalhe interno", async () => {
    const { app, autenticar } = await montar();
    autenticar.mockRejectedValueOnce(new Error("timeout exceeded when trying to connect"));

    const resposta = await app.inject({ method: "GET", url: "/t/logado", headers: cookieDe("token-admin") });

    expect(resposta.statusCode).toBe(503);
    expect(resposta.json()).toMatchObject({ erro: "indisponivel" });
    expect(resposta.body).not.toMatch(/timeout|connect/i);
  });
});

describe("IP de quem não é proxy confiável (CA7.11)", () => {
  it("X-Forwarded-For é ignorado: vale o endereço da conexão", async () => {
    const { app } = await montar();

    const resposta = await app.inject({
      method: "GET",
      url: "/t/ip",
      headers: { "x-forwarded-for": "203.0.113.9" },
    });

    expect(resposta.json()).toEqual({ ok: true });
  });
});

describe("o que fica no log de segurança (RN27, review B)", () => {
  it("CSRF recusado: evento csrf_invalido, com o IP, e sem a Origin nem o token", async () => {
    const { app, log } = await montar();

    await app.inject({ method: "POST", url: "/t/publica", headers: { origin: "https://evil.example" } });

    const linha =
      log()
        .split("\n")
        .find((l) => l.includes("csrf_invalido")) ?? "";
    expect(JSON.parse(linha)).toMatchObject({ canal: "seguranca", evento: "csrf_invalido", ip: "127.0.0.1" });
    expect(log()).not.toContain("evil.example");
  });

  it("token CSRF errado numa rota autenticada: csrf_invalido, com a pessoa", async () => {
    const { app, log } = await montar();

    await app.inject({
      method: "POST",
      url: "/t/admin",
      headers: { ...cookieDe("token-admin"), origin: ORIGEM },
      payload: { nome: "x" },
    });

    const linha =
      log()
        .split("\n")
        .find((l) => l.includes("csrf_invalido")) ?? "";
    expect(JSON.parse(linha)).toMatchObject({ evento: "csrf_invalido", usuarioId: "usuario-s-admin" });
  });

  it("papel que não alcança a rota: acesso_negado, com a pessoa", async () => {
    const { app, log } = await montar();

    await app.inject({ method: "GET", url: "/t/admin", headers: cookieDe("token-editor") });

    const linha =
      log()
        .split("\n")
        .find((l) => l.includes("acesso_negado")) ?? "";
    expect(JSON.parse(linha)).toMatchObject({
      canal: "seguranca",
      evento: "acesso_negado",
      usuarioId: "usuario-s-editor",
    });
  });

  it("requisição boa não deixa evento de alerta", async () => {
    const { app, log } = await montar();

    await app.inject({ method: "GET", url: "/t/logado", headers: cookieDe("token-admin") });

    expect(log()).not.toMatch(/csrf_invalido|acesso_negado/);
  });
});

describe("cookie do 'Manter conectado' acompanha a renovação (CA1.4, review B)", () => {
  const AGORA_FIXA = new Date("2026-11-24T12:00:00Z");
  const EM_30_DIAS = new Date(AGORA_FIXA.getTime() + 30 * 24 * 3600 * 1000);
  const renovada = (lembrar: boolean, renovacao: boolean): Autenticacao => ({
    ...sessaoDe("s-lembra", "admin"),
    sessao: { ...sessaoDe("s-lembra", "admin").sessao, lembrar, expiraEm: EM_30_DIAS },
    ...(renovacao && { renovacao: { expiraEm: EM_30_DIAS, agora: AGORA_FIXA } }),
  });

  it("sessão lembrada que acabou de ser renovada: reemite o cookie com o Max-Age que resta", async () => {
    const { app, autenticar } = await montar();
    autenticar.mockResolvedValueOnce(renovada(true, true));

    const resposta = await app.inject({ method: "GET", url: "/t/logado", headers: cookieDe("token-admin") });

    const cookie = String(resposta.headers["set-cookie"]);
    expect(cookie).toMatch(/__Host-sessao=token-admin/);
    expect(cookie).toContain(`Max-Age=${String(30 * 24 * 3600)}`);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/Secure/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    expect(cookie).toMatch(/Path=\//i);
  });

  it("sessão lembrada sem renovação agora (dentro do minuto): não mexe no cookie", async () => {
    const { app, autenticar } = await montar();
    autenticar.mockResolvedValueOnce(renovada(true, false));

    const resposta = await app.inject({ method: "GET", url: "/t/logado", headers: cookieDe("token-admin") });

    expect(resposta.headers["set-cookie"]).toBeUndefined();
  });

  it("sessão comum (cookie de sessão, sem 'Manter conectado'): nunca reemite", async () => {
    const { app, autenticar } = await montar();
    autenticar.mockResolvedValueOnce(renovada(false, true));

    const resposta = await app.inject({ method: "GET", url: "/t/logado", headers: cookieDe("token-admin") });

    expect(resposta.headers["set-cookie"]).toBeUndefined();
  });
});

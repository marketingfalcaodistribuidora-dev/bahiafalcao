// Autenticação por sessão no PostgreSQL real (spec 002, T008; RN16; CA3.1, CA3.3, CA3.4, CA3.5, CA4.8):
// uma consulta só junta a sessão e a pessoa; sessão vencida, apagada ou de pessoa que não está ativa
// não autentica mesmo que a linha exista; o papel novo vale na próxima requisição; cookie com formato
// impossível nem chega ao banco.
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { montarApp } from "../../../src/app.js";
import { criarAutenticacao } from "../../../src/modules/auth/autenticacao.js";
import { criarSessao, revogarSessao } from "../../../src/modules/auth/sessoes.js";
import { criarBanco, type Banco } from "../../../src/shared/banco.js";
import { configuracaoDeTeste } from "../../unit/app/apoio-app.js";
import { criarBancoDoArquivo, type BancoDoArquivo } from "../../apoio/banco.js";
import { AGORA_DE_TESTE, criarUsuarioNoBanco } from "../../apoio/fabricas.js";

const HORA = 60 * 60 * 1000;
const MINUTO = 60 * 1000;
const configuracao = configuracaoDeTeste();

let doArquivo: BancoDoArquivo;
let banco: Banco;
let app: FastifyInstance;
let agora = AGORA_DE_TESTE.getTime();
const consultas: string[] = [];

/** O cliente criado com registrarConsultas emite o texto de cada consulta (o tipo padrão não o declara). */
interface ClienteComEventos {
  $on(evento: "query", ouvinte: (evento: { query: string }) => void): void;
}

const prisma = () => banco.administracao;
const cookieDe = (token: string) => ({ cookie: `__Host-sessao=${token}` });
const RESPOSTA = { 200: z.object({ ok: z.boolean() }) };

beforeAll(async () => {
  doArquivo = await criarBancoDoArquivo();
  banco = criarBanco({
    url: doArquivo.url,
    conexoes: { publico: 2, administracao: 5 },
    registrarConsultas: true,
  });
  (banco.administracao as unknown as ClienteComEventos).$on("query", (evento) => consultas.push(evento.query));
  const relogio = { agora: () => agora };
  app = await montarApp({
    configuracao,
    relogio,
    verificarBanco: () => Promise.resolve(),
    autenticar: criarAutenticacao({
      cliente: banco.administracao,
      configuracao: configuracao.acesso.sessao,
      relogio,
    }),
  });
  app.get("/t/logado", { config: { acesso: "logado" }, schema: { response: RESPOSTA } }, () => ({ ok: true }));
  app.get("/t/admin", { config: { acesso: "admin" }, schema: { response: RESPOSTA } }, () => ({ ok: true }));
  app.get(
    "/t/eu",
    { config: { acesso: "logado" }, schema: { response: { 200: z.object({ campos: z.array(z.string()) }) } } },
    (pedido) => ({ campos: Object.keys(pedido.autenticacao?.usuario ?? {}).sort() }),
  );
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await banco.fechar();
  await doArquivo.apagar();
});
beforeEach(() => {
  agora = AGORA_DE_TESTE.getTime();
  consultas.length = 0;
});

async function pessoaComSessao(ajustes: Parameters<typeof criarUsuarioNoBanco>[1] = {}, lembrar = false) {
  const usuario = await criarUsuarioNoBanco(prisma(), ajustes);
  const { token, sessao } = await prisma().$transaction((tx) =>
    criarSessao(tx, {
      usuarioId: usuario.id,
      lembrar,
      userAgent: undefined,
      ip: undefined,
      agora: AGORA_DE_TESTE,
      configuracao: configuracao.acesso.sessao,
    }),
  );
  return { usuario, token, sessao };
}

describe("sessão válida (CA3.1)", () => {
  it("autentica com UMA consulta que junta a sessão e a pessoa", async () => {
    const { token } = await pessoaComSessao();
    consultas.length = 0;

    const resposta = await app.inject({ method: "GET", url: "/t/logado", headers: cookieDe(token) });

    expect(resposta.statusCode).toBe(200);
    const leituras = consultas.filter((consulta) => /^\s*SELECT/i.test(consulta));
    expect(leituras).toHaveLength(1);
    expect(leituras[0]).toMatch(/sessao/);
    expect(leituras[0]).toMatch(/usuario/);
  });

  it("a rota enxerga só id, nome, e-mail e papel da pessoa (nunca o hash da senha)", async () => {
    const { token } = await pessoaComSessao();

    const resposta = await app.inject({ method: "GET", url: "/t/eu", headers: cookieDe(token) });

    expect(resposta.json()).toEqual({ campos: ["email", "id", "nome", "papel"] });
  });

  it("renova a validade e grava o último uso (no máximo uma vez por minuto)", async () => {
    const { token, sessao } = await pessoaComSessao();
    agora += 10 * MINUTO;

    await app.inject({ method: "GET", url: "/t/logado", headers: cookieDe(token) });

    await vi.waitFor(async () => {
      const linha = await prisma().sessao.findUniqueOrThrow({ where: { id: sessao.id } });
      expect(linha.ultimoUso.getTime()).toBe(agora);
      expect(linha.expiraEm.getTime()).toBe(agora + 8 * HORA);
    });
  });
});

describe("cookie do 'Manter conectado' acompanha a renovação (CA1.4)", () => {
  it("renovou: reemite o cookie com os 30 dias que valem a partir de agora; dentro do minuto, não mexe", async () => {
    const { token } = await pessoaComSessao({}, true);
    agora += 10 * MINUTO;

    const primeira = await app.inject({ method: "GET", url: "/t/logado", headers: cookieDe(token) });
    const segunda = await app.inject({ method: "GET", url: "/t/logado", headers: cookieDe(token) });

    expect(String(primeira.headers["set-cookie"])).toContain(`__Host-sessao=${token}`);
    expect(String(primeira.headers["set-cookie"])).toContain("Max-Age=2592000");
    expect(segunda.headers["set-cookie"]).toBeUndefined();
  });

  it("perto do teto de 90 dias o Max-Age é o que resta até o teto, e não mais 30 dias", async () => {
    const { token, sessao } = await pessoaComSessao({}, true);
    // Uma sessão antiga, em uso: faltam 10 dias para o teto de 90 e ela ainda está válida.
    await prisma().sessao.update({
      where: { id: sessao.id },
      data: { limiteEm: new Date(agora + 10 * 24 * 60 * MINUTO), expiraEm: new Date(agora + 24 * 60 * MINUTO) },
    });
    agora += 10 * MINUTO;

    const resposta = await app.inject({ method: "GET", url: "/t/logado", headers: cookieDe(token) });

    expect(String(resposta.headers["set-cookie"])).toContain(`Max-Age=${String((10 * 24 * 60 - 10) * 60)}`);
  });

  it("sessão comum (sem 'Manter conectado') nunca reemite o cookie", async () => {
    const { token } = await pessoaComSessao();
    agora += 10 * MINUTO;

    const resposta = await app.inject({ method: "GET", url: "/t/logado", headers: cookieDe(token) });

    expect(resposta.headers["set-cookie"]).toBeUndefined();
  });
});

describe("sessão que não vale: 401 sessao_expirada (CA3.4)", () => {
  it("vencida por inatividade (8 horas sem uso)", async () => {
    const { token } = await pessoaComSessao();
    agora += 8 * HORA + 1000;

    const resposta = await app.inject({ method: "GET", url: "/t/logado", headers: cookieDe(token) });

    expect(resposta.statusCode).toBe(401);
    expect(resposta.json()).toMatchObject({ erro: "sessao_expirada" });
  });

  it("vale até o último instante antes de expirar", async () => {
    const { token } = await pessoaComSessao();
    agora += 8 * HORA - 1;

    const resposta = await app.inject({ method: "GET", url: "/t/logado", headers: cookieDe(token) });

    expect(resposta.statusCode).toBe(200);
  });

  it("apagada (logout, 'sair de todos os outros')", async () => {
    const { token, usuario, sessao } = await pessoaComSessao();
    await prisma().$transaction((tx) => revogarSessao(tx, { usuarioId: usuario.id, sessaoId: sessao.id }));

    const resposta = await app.inject({ method: "GET", url: "/t/logado", headers: cookieDe(token) });

    expect(resposta.statusCode).toBe(401);
    expect(resposta.json()).toMatchObject({ erro: "sessao_expirada" });
  });

  it("token que nunca existiu", async () => {
    const resposta = await app.inject({
      method: "GET",
      url: "/t/logado",
      headers: cookieDe("A".repeat(43)),
    });

    expect(resposta.statusCode).toBe(401);
  });

  it.each([
    ["curto demais", "abc"],
    ["longo demais", "A".repeat(200)],
    ["com caracteres fora do base64url", `${"A".repeat(42)}!`],
    ["com aspas e SQL", `'; DROP TABLE sessao;--${"A".repeat(30)}`],
  ])("cookie com formato impossível (%s) nem chega ao banco", async (_caso, valor) => {
    consultas.length = 0;

    const resposta = await app.inject({
      method: "GET",
      url: "/t/logado",
      headers: cookieDe(encodeURIComponent(valor)),
    });

    expect(resposta.statusCode).toBe(401);
    expect(consultas.filter((consulta) => consulta.includes("sessao"))).toEqual([]);
  });
});

describe("pessoa que não está ativa não autentica, mesmo com a linha da sessão (CA3.3, CA4.8)", () => {
  it.each(["desativado", "excluido"] as const)("situação %s: 401 na requisição seguinte", async (situacao) => {
    const { token, usuario } = await pessoaComSessao();
    const antes = await app.inject({ method: "GET", url: "/t/logado", headers: cookieDe(token) });

    await prisma().usuario.update({
      where: { id: usuario.id },
      data:
        situacao === "excluido"
          ? { situacao, nome: null, email: null, senhaHash: null, excluidoEm: AGORA_DE_TESTE }
          : { situacao },
    });
    const depois = await app.inject({ method: "GET", url: "/t/logado", headers: cookieDe(token) });

    expect(antes.statusCode).toBe(200);
    expect(depois.statusCode).toBe(401);
    expect(depois.json()).toMatchObject({ erro: "sessao_expirada" });
    expect(await prisma().sessao.count({ where: { usuarioId: usuario.id } })).toBe(1);
  });
});

describe("papel (CA3.5)", () => {
  it("o papel novo vale na próxima requisição, nos dois sentidos", async () => {
    const { token, usuario } = await pessoaComSessao({ papel: "editor" });
    const comoEditor = await app.inject({ method: "GET", url: "/t/admin", headers: cookieDe(token) });

    await prisma().usuario.update({ where: { id: usuario.id }, data: { papel: "admin" } });
    const comoAdmin = await app.inject({ method: "GET", url: "/t/admin", headers: cookieDe(token) });

    await prisma().usuario.update({ where: { id: usuario.id }, data: { papel: "editor" } });
    const deNovoEditor = await app.inject({ method: "GET", url: "/t/admin", headers: cookieDe(token) });

    expect(comoEditor.statusCode).toBe(403);
    expect(comoAdmin.statusCode).toBe(200);
    expect(deNovoEditor.statusCode).toBe(403);
  });
});

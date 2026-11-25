// Rotas de login e logout pelo HTTP, com PostgreSQL real (spec 002, T009; RN12, RN21, RN26, RN27;
// CA1.3, CA1.5, CA2.6, CA5.1, CA7.5, CA7.6, CA7.9 base): o cookie, o token CSRF, a Origin, o formato
// do erro, o limite por IP, o corpo de 10 KB e o que NÃO aparece na resposta nem no log.
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { montarApp } from "../../../src/app.js";
import { criarAutenticacao } from "../../../src/modules/auth/autenticacao.js";
import { FilaDeHash } from "../../../src/modules/auth/fila-de-hash.js";
import { criarHashFalso, gerarHash } from "../../../src/modules/auth/senha.js";
import { EmailDeMemoria } from "../../../src/modules/email/memoria.js";
import { criarBanco, type Banco } from "../../../src/shared/banco.js";
import { configuracaoDeTeste } from "../../unit/app/apoio-app.js";
import { criarBancoDoArquivo, type BancoDoArquivo } from "../../apoio/banco.js";
import { AGORA_DE_TESTE, criarUsuarioNoBanco } from "../../apoio/fabricas.js";
import { Writable } from "node:stream";

const SENHA = "Cavalo-Azul-7Lua";
const ORIGEM = "https://admin.exemplo.com.br";
const LOGIN = "/api/admin/login";
const LOGOUT = "/api/admin/logout";

let doArquivo: BancoDoArquivo;
let banco: Banco;
let app: FastifyInstance;
let email: EmailDeMemoria;
let hashDaSenha: string;
let linhasDoLog: string[];

const prisma = () => banco.administracao;
const COM_ORIGEM = { origin: ORIGEM };

async function subirApp(limiteAcessoPorIp = 1000) {
  const base = configuracaoDeTeste();
  const configuracao = {
    ...base,
    acesso: { ...base.acesso, origensDaAdmin: [ORIGEM], limiteAcessoPorIp },
  };
  linhasDoLog = [];
  email = new EmailDeMemoria();
  const relogio = { agora: () => AGORA_DE_TESTE.getTime() };
  const novo = await montarApp({
    configuracao,
    destinoDoLog: new Writable({
      write(pedaco: Buffer, _codificacao, pronto) {
        linhasDoLog.push(pedaco.toString("utf8"));
        pronto();
      },
    }),
    relogio,
    verificarBanco: () => Promise.resolve(),
    autenticar: criarAutenticacao({ cliente: prisma(), configuracao: configuracao.acesso.sessao, relogio }),
    acesso: {
      banco: prisma(),
      email,
      filaDeHash: new FilaDeHash({ concorrencia: 2, hashesPorSegundo: 100, relogio }),
      hashFalso: await criarHashFalso(),
    },
  });
  novo.get(
    "/t/logado",
    { config: { acesso: "logado" }, schema: { response: { 200: z.object({ ok: z.boolean() }) } } },
    () => ({
      ok: true,
    }),
  );
  novo.post(
    "/t/escrita",
    { config: { acesso: "logado" }, schema: { response: { 200: z.object({ ok: z.boolean() }) } } },
    () => ({
      ok: true,
    }),
  );
  await novo.ready();
  return novo;
}

beforeAll(async () => {
  doArquivo = await criarBancoDoArquivo();
  banco = criarBanco({ url: doArquivo.url, conexoes: { publico: 2, administracao: 5 } });
  hashDaSenha = await gerarHash(SENHA);
  app = await subirApp();
});
afterAll(async () => {
  await banco.fechar();
  await doArquivo.apagar();
});
beforeEach(async () => {
  await app.close();
  await prisma().tentativaDesconhecida.deleteMany();
  app = await subirApp();
});

const pessoa = () => criarUsuarioNoBanco(prisma(), { senhaHash: hashDaSenha });
const entrar = (payload: Record<string, unknown>, headers: Record<string, string> = COM_ORIGEM) =>
  app.inject({ method: "POST", url: LOGIN, headers, payload });

/** O valor do cookie de sessão da resposta, e a linha Set-Cookie inteira. */
function cookieDa(resposta: { headers: Record<string, unknown> }) {
  const bruto = resposta.headers["set-cookie"];
  const linha = (Array.isArray(bruto) ? bruto : [bruto])[0] as string;
  return { linha, valor: /__Host-sessao=([^;]*)/.exec(linha)?.[1] ?? "" };
}

describe("POST /api/admin/login (CA1.3, CA7.6)", () => {
  it("200 com a pessoa, o token CSRF e o cookie de sessão, sem nada interno", async () => {
    const usuario = await pessoa();

    const resposta = await entrar({ email: usuario.email, senha: SENHA });

    expect(resposta.statusCode).toBe(200);
    const corpo = resposta.json<{ usuario: Record<string, unknown>; csrfToken: string }>();
    expect(Object.keys(corpo.usuario).sort()).toEqual(
      ["criadoEm", "email", "id", "nome", "papel", "situacao", "ultimoAcesso"].sort(),
    );
    expect(corpo.usuario).toMatchObject({ id: usuario.id, situacao: "ativo", papel: "editor" });
    expect(corpo.csrfToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(resposta.body).not.toMatch(/senha|hash|argon2|tentativas|bloqueado/i);
  });

  it("o cookie é HttpOnly, Secure, SameSite=Lax, Path=/, sem Domain e sem Max-Age (cookie de sessão)", async () => {
    const usuario = await pessoa();

    const { linha, valor } = cookieDa(await entrar({ email: usuario.email, senha: SENHA }));

    expect(valor).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(linha).toMatch(/HttpOnly/i);
    expect(linha).toMatch(/Secure/i);
    expect(linha).toMatch(/SameSite=Lax/i);
    expect(linha).toMatch(/Path=\//i);
    expect(linha).not.toMatch(/Domain=/i);
    expect(linha).not.toMatch(/Max-Age|Expires/i);
  });

  it("com 'Manter conectado' o Max-Age é o tempo que resta (30 dias)", async () => {
    const usuario = await pessoa();

    const { linha } = cookieDa(await entrar({ email: usuario.email, senha: SENHA, manterConectado: true }));

    expect(linha).toContain(`Max-Age=${String(30 * 24 * 3600)}`);
  });

  it("a resposta não é guardada em cache", async () => {
    const usuario = await pessoa();

    const resposta = await entrar({ email: usuario.email, senha: SENHA });

    expect(resposta.headers["cache-control"]).toBe("no-store");
  });

  it("o cookie e o token CSRF da resposta autenticam as próximas requisições, inclusive de escrita", async () => {
    const usuario = await pessoa();
    const resposta = await entrar({ email: usuario.email, senha: SENHA });
    const { valor } = cookieDa(resposta);
    const { csrfToken } = resposta.json<{ csrfToken: string }>();

    const leitura = await app.inject({
      method: "GET",
      url: "/t/logado",
      headers: { cookie: `__Host-sessao=${valor}` },
    });
    const escrita = await app.inject({
      method: "POST",
      url: "/t/escrita",
      headers: { cookie: `__Host-sessao=${valor}`, origin: ORIGEM, "x-csrf-token": csrfToken },
      payload: {},
    });

    expect(leitura.statusCode).toBe(200);
    expect(escrita.statusCode).toBe(200);
  });

  it("login com um cookie antigo: token novo, e o antigo deixa de servir (CA7.5)", async () => {
    const usuario = await pessoa();
    const primeiro = cookieDa(await entrar({ email: usuario.email, senha: SENHA }));

    const segundo = cookieDa(
      await entrar(
        { email: usuario.email, senha: SENHA },
        { ...COM_ORIGEM, cookie: `__Host-sessao=${primeiro.valor}` },
      ),
    );

    expect(segundo.valor).not.toBe(primeiro.valor);
    const antigo = await app.inject({
      method: "GET",
      url: "/t/logado",
      headers: { cookie: `__Host-sessao=${primeiro.valor}` },
    });
    expect(antigo.statusCode).toBe(401);
  });
});

describe("erros do login (CA2.6, CA5.1)", () => {
  it("campo vazio: 400 apontando o campo", async () => {
    const resposta = await entrar({ email: "", senha: SENHA });

    expect(resposta.statusCode).toBe(400);
    expect(resposta.json()).toMatchObject({ erro: "validacao", campos: { email: expect.any(String) } });
  });

  it("senha vazia ou de mais de 128 caracteres: 400 (nem chega à fila de hash)", async () => {
    const vazia = await entrar({ email: "ana@exemplo.com", senha: "" });
    const enorme = await entrar({ email: "ana@exemplo.com", senha: "a".repeat(129) });

    expect(vazia.statusCode).toBe(400);
    expect(vazia.json()).toMatchObject({ campos: { senha: expect.any(String) } });
    expect(enorme.statusCode).toBe(400);
  });

  it("campo que o schema não conhece: 400", async () => {
    const resposta = await entrar({ email: "ana@exemplo.com", senha: SENHA, papel: "admin" });

    expect(resposta.statusCode).toBe(400);
  });

  it("corpo acima de 10 KB: 413", async () => {
    const resposta = await entrar({ email: "ana@exemplo.com", senha: SENHA, lixo: "x".repeat(11 * 1024) });

    expect(resposta.statusCode).toBe(413);
  });

  it("credenciais erradas: 401 credenciais_invalidas com a mensagem genérica, sem cookie", async () => {
    const usuario = await pessoa();

    const certa = await entrar({ email: usuario.email, senha: "errada" });
    const inexistente = await entrar({ email: "ninguem@exemplo.com", senha: "errada" });

    expect(certa.statusCode).toBe(401);
    expect(certa.json()).toEqual({ erro: "credenciais_invalidas", mensagem: "E-mail ou senha incorretos." });
    expect(inexistente.statusCode).toBe(401);
    expect(inexistente.body).toBe(certa.body);
    expect(certa.headers["set-cookie"]).toBeUndefined();
  });

  it("conta desativada com a senha certa: 403 conta_desativada", async () => {
    const usuario = await criarUsuarioNoBanco(prisma(), { senhaHash: hashDaSenha, situacao: "desativado" });

    const resposta = await entrar({ email: usuario.email, senha: SENHA });

    expect(resposta.statusCode).toBe(403);
    expect(resposta.json()).toMatchObject({ erro: "conta_desativada" });
  });

  it("depois de cinco erros: 423 conta_bloqueada, igual para e-mail que existe e que não existe", async () => {
    const usuario = await pessoa();
    for (let i = 0; i < 5; i++) {
      await entrar({ email: usuario.email, senha: "errada" });
      await entrar({ email: "ninguem@exemplo.com", senha: "errada" });
    }

    const deQuemExiste = await entrar({ email: usuario.email, senha: SENHA });
    const deQuemNaoExiste = await entrar({ email: "ninguem@exemplo.com", senha: SENHA });

    expect(deQuemExiste.statusCode).toBe(423);
    expect(deQuemExiste.json()).toMatchObject({ erro: "conta_bloqueada" });
    expect(deQuemNaoExiste.statusCode).toBe(423);
    expect(deQuemNaoExiste.body).toBe(deQuemExiste.body);
  });

  it("o aviso de bloqueio sai depois da resposta, por e-mail", async () => {
    const usuario = await pessoa();
    for (let i = 0; i < 5; i++) await entrar({ email: usuario.email, senha: "errada" });
    await app.filasDeTarefas.esvaziar(5000);

    expect(email.enviadas).toHaveLength(1);
    expect(email.enviadas[0]?.para).toBe(usuario.email);
  });
});

describe("Origin e limite por IP (RN21, RN22)", () => {
  it("sem Origin (nem Referer): 403 csrf_invalido, e o login nem é tentado", async () => {
    const usuario = await pessoa();

    const resposta = await entrar({ email: usuario.email, senha: SENHA }, {});

    expect(resposta.statusCode).toBe(403);
    expect(resposta.json()).toMatchObject({ erro: "csrf_invalido" });
    expect(await prisma().sessao.count({ where: { usuarioId: usuario.id } })).toBe(0);
  });

  it("Origin de fora: 403", async () => {
    const resposta = await entrar({ email: "a@b.com", senha: SENHA }, { origin: "https://evil.example" });

    expect(resposta.statusCode).toBe(403);
  });

  it("o limite do login vale por bloco /64 de IPv6: trocar de endereço dentro do bloco não ganha novas tentativas", async () => {
    await app.close();
    app = await subirApp(3);
    const usuario = await pessoa();

    const respostas = [];
    for (let i = 0; i < 5; i++) {
      respostas.push(
        await app.inject({
          method: "POST",
          url: LOGIN,
          headers: COM_ORIGEM,
          remoteAddress: `2001:db8:abcd:12::${(i + 1).toString(16)}`,
          payload: { email: usuario.email, senha: "errada" },
        }),
      );
    }

    expect(respostas.map((r) => r.statusCode)).toEqual([401, 401, 401, 429, 429]);
  });

  it("acima do limite por IP: 429, antes de qualquer hash", async () => {
    await app.close();
    app = await subirApp(3);
    const usuario = await pessoa();

    const respostas = [];
    for (let i = 0; i < 5; i++) respostas.push(await entrar({ email: usuario.email, senha: "errada" }));

    expect(respostas.map((r) => r.statusCode)).toEqual([401, 401, 401, 429, 429]);
    expect(respostas[3]?.json()).toMatchObject({ erro: "muitas_requisicoes" });
  });
});

describe("POST /api/admin/logout (CA1.5)", () => {
  it("apaga a sessão no servidor, limpa o cookie e responde 204; o mesmo cookie deixa de servir", async () => {
    const usuario = await pessoa();
    const { valor } = cookieDa(await entrar({ email: usuario.email, senha: SENHA }));

    const saida = await app.inject({
      method: "POST",
      url: LOGOUT,
      headers: { ...COM_ORIGEM, cookie: `__Host-sessao=${valor}` },
    });

    expect(saida.statusCode).toBe(204);
    expect(saida.body).toBe("");
    const { linha } = cookieDa(saida);
    expect(linha).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/i);
    expect(linha).toMatch(/Secure/i);
    expect(await prisma().sessao.count({ where: { usuarioId: usuario.id } })).toBe(0);
    const depois = await app.inject({ method: "GET", url: "/t/logado", headers: { cookie: `__Host-sessao=${valor}` } });
    expect(depois.statusCode).toBe(401);
  });

  it("o corpo, se vier, tem de ser vazio: campo desconhecido é 400", async () => {
    const vazio = await app.inject({ method: "POST", url: LOGOUT, headers: COM_ORIGEM, payload: {} });
    const comCampo = await app.inject({ method: "POST", url: LOGOUT, headers: COM_ORIGEM, payload: { x: 1 } });

    expect(vazio.statusCode).toBe(204);
    expect(comCampo.statusCode).toBe(400);
    expect(comCampo.json()).toMatchObject({ erro: "validacao" });
  });

  it("sem sessão (ou com cookie qualquer) também responde 204: sair é sempre possível", async () => {
    const sem = await app.inject({ method: "POST", url: LOGOUT, headers: COM_ORIGEM });
    const lixo = await app.inject({
      method: "POST",
      url: LOGOUT,
      headers: { ...COM_ORIGEM, cookie: "__Host-sessao='; DROP TABLE sessao;--" },
    });

    expect(sem.statusCode).toBe(204);
    expect(lixo.statusCode).toBe(204);
  });

  it("só apaga a sessão do cookie: as outras da mesma pessoa continuam", async () => {
    const usuario = await pessoa();
    const a = cookieDa(await entrar({ email: usuario.email, senha: SENHA }));
    const b = cookieDa(await entrar({ email: usuario.email, senha: SENHA }));

    await app.inject({ method: "POST", url: LOGOUT, headers: { ...COM_ORIGEM, cookie: `__Host-sessao=${a.valor}` } });

    expect(await prisma().sessao.count({ where: { usuarioId: usuario.id } })).toBe(1);
    const outra = await app.inject({
      method: "GET",
      url: "/t/logado",
      headers: { cookie: `__Host-sessao=${b.valor}` },
    });
    expect(outra.statusCode).toBe(200);
  });

  it("sem Origin: 403 csrf_invalido", async () => {
    const resposta = await app.inject({ method: "POST", url: LOGOUT });

    expect(resposta.statusCode).toBe(403);
  });
});

describe("o que nunca aparece no log (CA7.9)", () => {
  it("nem o e-mail, nem a senha, nem o cookie, nem o token CSRF, depois de login, erro, bloqueio e logout", async () => {
    const usuario = await pessoa();
    const certo = await entrar({ email: usuario.email, senha: SENHA });
    const { valor } = cookieDa(certo);
    const { csrfToken } = certo.json<{ csrfToken: string }>();
    for (let i = 0; i < 6; i++) await entrar({ email: usuario.email, senha: "senha-errada-xyz" });
    await entrar({ email: "fantasma-do-log@exemplo.com", senha: "senha-errada-xyz" });
    await app.inject({ method: "POST", url: LOGOUT, headers: { ...COM_ORIGEM, cookie: `__Host-sessao=${valor}` } });
    await app.filasDeTarefas.esvaziar(5000);

    const log = linhasDoLog.join("");
    for (const segredo of [usuario.email ?? "x@", "fantasma-do-log", SENHA, "senha-errada-xyz", valor, csrfToken]) {
      expect(log).not.toContain(segredo);
    }
    expect(log).toContain('"canal":"seguranca"');
  });
});

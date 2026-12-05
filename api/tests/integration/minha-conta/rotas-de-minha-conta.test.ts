// Rotas de "Minha conta" pelo HTTP, com PostgreSQL real e login de verdade (spec 002, T012; RN15, RN17,
// RN20, RN21; CA1.13 a CA1.14, CA2.8, CA3.7, CA3.11, CA5.10): qualquer papel logado entra, toda escrita pede
// Origin e token CSRF, a entrada é estrita (nada de `papel`, `situacao` nem `email` direto), a senha atual
// errada é 403 (nunca 401) e conta no bloqueio, e a confirmação da troca de e-mail é pública (só Origin).
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { montarApp } from "../../../src/app.js";
import { criarAutenticacao } from "../../../src/modules/auth/autenticacao.js";
import { FilaDeHash } from "../../../src/modules/auth/fila-de-hash.js";
import { criarHashFalso, gerarHash } from "../../../src/modules/auth/senha.js";
import { hashDoToken } from "../../../src/modules/auth/tokens.js";
import { EmailDeMemoria } from "../../../src/modules/email/memoria.js";
import { criarBanco, type Banco } from "../../../src/shared/banco.js";
import { configuracaoDeTeste } from "../../unit/app/apoio-app.js";
import { criarBancoDoArquivo, type BancoDoArquivo } from "../../apoio/banco.js";
import { AGORA_DE_TESTE, criarUsuarioNoBanco } from "../../apoio/fabricas.js";

const SENHA = "Cavalo-Azul-7Lua";
const NOVA_SENHA = "Pinguim-Verde-9Sol";
const ORIGEM = "https://admin.exemplo.com.br";
const BASE = "/api/admin";

let doArquivo: BancoDoArquivo;
let banco: Banco;
let app: FastifyInstance;
let email: EmailDeMemoria;
let hashDaSenha: string;
const prisma = () => banco.administracao;

beforeAll(async () => {
  doArquivo = await criarBancoDoArquivo();
  banco = criarBanco({ url: doArquivo.url, conexoes: { publico: 2, administracao: 5 } });
  hashDaSenha = await gerarHash(SENHA);
  const base = configuracaoDeTeste();
  const configuracao = {
    ...base,
    limiteGeralPorMinuto: 10_000,
    acesso: { ...base.acesso, origensDaAdmin: [ORIGEM], limiteAcessoPorIp: 1000 },
  };
  email = new EmailDeMemoria();
  const relogio = { agora: () => AGORA_DE_TESTE.getTime() };
  app = await montarApp({
    configuracao,
    relogio,
    verificarBanco: () => Promise.resolve(),
    autenticar: criarAutenticacao({ cliente: prisma(), configuracao: configuracao.acesso.sessao, relogio }),
    acesso: {
      banco: prisma(),
      email,
      filaDeHash: new FilaDeHash({ concorrencia: 2, hashesPorSegundo: 1000, relogio }),
      hashFalso: await criarHashFalso(),
    },
  });
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await banco.fechar();
  await doArquivo.apagar();
});

interface Sessao {
  id: string;
  email: string;
  cookie: string;
  cabecalhos: Record<string, string>;
  linhaDoCookie: string;
}

async function entrarComo(papel: "admin" | "editor", manterConectado = false): Promise<Sessao> {
  const usuario = await criarUsuarioNoBanco(prisma(), { papel, senhaHash: hashDaSenha });
  return entrarCom(usuario.id, usuario.email ?? "", manterConectado);
}

async function entrarCom(id: string, enderecoDeEmail: string, manterConectado = false): Promise<Sessao> {
  const resposta = await app.inject({
    method: "POST",
    url: `${BASE}/login`,
    headers: { origin: ORIGEM },
    payload: { email: enderecoDeEmail, senha: SENHA, manterConectado },
  });
  const bruto = resposta.headers["set-cookie"];
  const linhaDoCookie = String((Array.isArray(bruto) ? bruto : [bruto])[0]);
  const cookie = /__Host-sessao=([^;]*)/.exec(linhaDoCookie)?.[1] ?? "";
  const { csrfToken } = resposta.json<{ csrfToken: string }>();
  return {
    id,
    email: enderecoDeEmail,
    cookie,
    linhaDoCookie,
    cabecalhos: { cookie: `__Host-sessao=${cookie}`, origin: ORIGEM, "x-csrf-token": csrfToken },
  };
}

const chamar = (
  sessao: Sessao | null,
  metodo: "GET" | "POST" | "PUT" | "DELETE",
  url: string,
  payload?: Record<string, unknown>,
  cabecalhos: Record<string, string> | null = null,
) =>
  app.inject({
    method: metodo,
    url: `${BASE}${url}`,
    headers: cabecalhos ?? sessao?.cabecalhos ?? {},
    ...(payload !== undefined && { payload }),
  });

const ROTAS: { nome: string; metodo: "GET" | "PUT" | "DELETE"; url: string; corpo?: Record<string, unknown> }[] = [
  { nome: "GET /minha-conta", metodo: "GET", url: "/minha-conta" },
  { nome: "PUT /minha-conta", metodo: "PUT", url: "/minha-conta", corpo: { nome: "Nome Novo" } },
  {
    nome: "PUT /minha-conta/senha",
    metodo: "PUT",
    url: "/minha-conta/senha",
    corpo: { senhaAtual: SENHA, senhaNova: NOVA_SENHA },
  },
  { nome: "GET /minha-conta/sessoes", metodo: "GET", url: "/minha-conta/sessoes" },
  { nome: "DELETE /minha-conta/sessoes", metodo: "DELETE", url: "/minha-conta/sessoes" },
  {
    nome: "DELETE /minha-conta/sessoes/{id}",
    metodo: "DELETE",
    url: "/minha-conta/sessoes/00000000-0000-4000-8000-000000000000",
  },
];

describe("quem pode e o que pede (CA3.1, CA3.6)", () => {
  it.each(ROTAS)("$nome: anônimo recebe 401", async ({ metodo, url, corpo }) => {
    const resposta = await chamar(null, metodo, url, corpo, { origin: ORIGEM });

    expect(resposta.statusCode).toBe(401);
    expect(resposta.json()).toMatchObject({ erro: "nao_autenticado" });
  });

  it.each(ROTAS.filter((rota) => rota.metodo !== "GET"))(
    "$nome: logado sem o token CSRF recebe 403 csrf_invalido",
    async ({ metodo, url, corpo }) => {
      const quem = await entrarComo("editor");
      const semToken = Object.fromEntries(Object.entries(quem.cabecalhos).filter(([nome]) => nome !== "x-csrf-token"));

      const resposta = await chamar(quem, metodo, url, corpo, semToken);

      expect(resposta.statusCode).toBe(403);
      expect(resposta.json()).toMatchObject({ erro: "csrf_invalido" });
    },
  );
});

describe("GET /minha-conta (CA1.13)", () => {
  it("o Editor também entra: devolve a pessoa e o token CSRF, sem campo interno", async () => {
    const quem = await entrarComo("editor");

    const resposta = await chamar(quem, "GET", "/minha-conta");

    expect(resposta.statusCode).toBe(200);
    const corpo = resposta.json<{ usuario: Record<string, unknown>; csrfToken: string; emailPendente?: string }>();
    expect(corpo.usuario).toMatchObject({ id: quem.id, email: quem.email, papel: "editor", situacao: "ativo" });
    expect(Object.keys(corpo.usuario).sort()).toEqual(
      ["criadoEm", "email", "id", "nome", "papel", "situacao", "ultimoAcesso"].sort(),
    );
    expect(corpo.csrfToken).toBe(quem.cabecalhos["x-csrf-token"]);
    expect(corpo.emailPendente).toBeUndefined();
    expect(resposta.body).not.toMatch(/senha|hash|argon2/i);
  });
});

describe("PUT /minha-conta (CA1.13, CA1.13b, CA2.8, CA3.11, CA5.10)", () => {
  it("troca o nome, e vale na hora", async () => {
    const quem = await entrarComo("editor");

    const resposta = await chamar(quem, "PUT", "/minha-conta", { nome: "Nome Novo Especial" });
    const depois = await chamar(quem, "GET", "/minha-conta");

    expect(resposta.statusCode).toBe(200);
    expect(resposta.json()).toMatchObject({ usuario: { nome: "Nome Novo Especial" } });
    expect(depois.json()).toMatchObject({ usuario: { nome: "Nome Novo Especial" } });
  });

  it.each([
    ["papel", { papel: "admin" }],
    ["situacao", { situacao: "ativo" }],
    ["email", { email: "outro@exemplo.com" }],
    ["constructor", { constructor: { x: 1 } }],
  ])("campo fora do contrato (%s): 400", async (_nome, extra) => {
    const quem = await entrarComo("editor");

    const resposta = await chamar(quem, "PUT", "/minha-conta", { nome: "Nome Novo", ...extra });

    expect(resposta.statusCode).toBe(400);
  });

  it("corpo sem nome nem emailNovo: 400; nome fora das regras: 400 no campo nome", async () => {
    const quem = await entrarComo("editor");

    const vazio = await chamar(quem, "PUT", "/minha-conta", {});
    const ruim = await chamar(quem, "PUT", "/minha-conta", { nome: "veja www.exemplo.com" });

    expect(vazio.statusCode).toBe(400);
    expect(ruim.statusCode).toBe(400);
    expect(ruim.json()).toMatchObject({ campos: { nome: expect.any(String) } });
  });

  it("trocar o e-mail sem a senha atual: 400 no campo senhaAtual; com a errada: 403 (nunca 401)", async () => {
    const quem = await entrarComo("editor");

    const sem = await chamar(quem, "PUT", "/minha-conta", { emailNovo: "novo@exemplo.com" });
    const errada = await chamar(quem, "PUT", "/minha-conta", { emailNovo: "novo@exemplo.com", senhaAtual: "errada" });

    expect(sem.statusCode).toBe(400);
    expect(sem.json()).toMatchObject({ erro: "validacao", campos: { senhaAtual: expect.any(String) } });
    expect(errada.statusCode).toBe(403);
    expect(errada.json()).toMatchObject({ erro: "senha_atual_incorreta" });
  });

  it("cinco senhas atuais erradas bloqueiam a conta: a sexta é 423, até com a senha certa (CA5.10)", async () => {
    const quem = await entrarComo("editor");
    for (let i = 0; i < 5; i++) {
      await chamar(quem, "PUT", "/minha-conta", { emailNovo: "novo@exemplo.com", senhaAtual: "errada" });
    }

    const sexta = await chamar(quem, "PUT", "/minha-conta", { emailNovo: "novo@exemplo.com", senhaAtual: SENHA });

    expect(sexta.statusCode).toBe(423);
    expect(sexta.json()).toMatchObject({ erro: "conta_bloqueada" });
  });

  it("com a senha certa: 200 com o e-mail pendente, nada muda, e o link vai ao endereço novo", async () => {
    const quem = await entrarComo("editor");

    const resposta = await chamar(quem, "PUT", "/minha-conta", {
      emailNovo: "  Pedido.Novo@Exemplo.com",
      senhaAtual: SENHA,
    });
    await app.filasDeTarefas.esvaziar(5000);
    const ver = await chamar(quem, "GET", "/minha-conta");

    expect(resposta.statusCode).toBe(200);
    expect(resposta.json()).toMatchObject({ usuario: { email: quem.email }, emailPendente: "pedido.novo@exemplo.com" });
    expect(ver.json()).toMatchObject({ usuario: { email: quem.email }, emailPendente: "pedido.novo@exemplo.com" });
    expect(email.enviadas.some((m) => m.para === "pedido.novo@exemplo.com")).toBe(true);
    expect(email.enviadas.some((m) => m.para === quem.email)).toBe(true);
  });
});

describe("PUT /minha-conta/senha (CA1.13, CA3.11)", () => {
  it("204: a senha muda, as outras sessões caem e a atual continua; o cookie nunca vira o de apagar", async () => {
    const atual = await entrarComo("editor", true);
    const outra = await entrarCom(atual.id, atual.email);

    const resposta = await chamar(atual, "PUT", "/minha-conta/senha", { senhaAtual: SENHA, senhaNova: NOVA_SENHA });
    const naAtual = await chamar(atual, "GET", "/minha-conta");
    const naOutra = await chamar(outra, "GET", "/minha-conta");
    const entrar = await app.inject({
      method: "POST",
      url: `${BASE}/login`,
      headers: { origin: ORIGEM },
      payload: { email: atual.email, senha: NOVA_SENHA },
    });

    expect(resposta.statusCode).toBe(204);
    expect(resposta.body).toBe("");
    expect(String(resposta.headers["set-cookie"] ?? "")).not.toMatch(/Max-Age=0/i);
    expect(naAtual.statusCode).toBe(200);
    expect(naOutra.statusCode).toBe(401);
    expect(entrar.statusCode).toBe(200);
  });

  it("senha atual errada: 403 senha_atual_incorreta; senha nova fora das regras: 400 no campo senhaNova", async () => {
    const quem = await entrarComo("editor");

    const errada = await chamar(quem, "PUT", "/minha-conta/senha", { senhaAtual: "errada", senhaNova: NOVA_SENHA });
    const fraca = await chamar(quem, "PUT", "/minha-conta/senha", { senhaAtual: SENHA, senhaNova: "abc" });

    expect(errada.statusCode).toBe(403);
    expect(errada.json()).toMatchObject({ erro: "senha_atual_incorreta" });
    expect(fraca.statusCode).toBe(400);
    expect(fraca.json()).toMatchObject({ campos: { senhaNova: expect.any(String) } });
    expect(JSON.stringify(fraca.json())).not.toContain("abc");
  });

  it("senhas de mais de 128 caracteres, campos que faltam ou sobram: 400", async () => {
    const quem = await entrarComo("editor");

    const respostas = await Promise.all([
      chamar(quem, "PUT", "/minha-conta/senha", { senhaAtual: "a".repeat(129), senhaNova: NOVA_SENHA }),
      chamar(quem, "PUT", "/minha-conta/senha", { senhaAtual: SENHA, senhaNova: "a".repeat(129) }),
      chamar(quem, "PUT", "/minha-conta/senha", { senhaNova: NOVA_SENHA }),
      chamar(quem, "PUT", "/minha-conta/senha", { senhaAtual: SENHA, senhaNova: NOVA_SENHA, x: 1 }),
    ]);

    for (const resposta of respostas) expect(resposta.statusCode).toBe(400);
  });
});

describe("aparelhos (CA1.14, CA3.7)", () => {
  it("lista só as próprias sessões, marcando a atual", async () => {
    const atual = await entrarComo("editor");
    await entrarCom(atual.id, atual.email);
    await entrarComo("editor");

    const resposta = await chamar(atual, "GET", "/minha-conta/sessoes");

    const lista = resposta.json<{ id: string; atual: boolean }[]>();
    expect(resposta.statusCode).toBe(200);
    expect(lista).toHaveLength(2);
    expect(lista.filter((s) => s.atual)).toHaveLength(1);
    expect(Object.keys(lista[0] ?? {}).sort()).toEqual(["atual", "id", "navegador", "sistema", "ultimoUso"]);
  });

  it("desconecta uma sessão própria (204); a de outra pessoa, ou inexistente, dá 404 (CA3.7)", async () => {
    const atual = await entrarComo("editor");
    const outraSessao = await entrarCom(atual.id, atual.email);
    const deOutraPessoa = await entrarComo("editor");
    const idDaOutra = (await prisma().sessao.findFirstOrThrow({ where: { usuarioId: deOutraPessoa.id } })).id;
    const idDaMinha = (
      await prisma().sessao.findFirstOrThrow({ where: { tokenHash: hashDoToken(outraSessao.cookie) } })
    ).id;

    const dela = await chamar(atual, "DELETE", `/minha-conta/sessoes/${idDaOutra}`);
    const inexistente = await chamar(atual, "DELETE", "/minha-conta/sessoes/00000000-0000-4000-8000-000000000000");
    const minha = await chamar(atual, "DELETE", `/minha-conta/sessoes/${idDaMinha}`);
    const naDesconectada = await chamar(outraSessao, "GET", "/minha-conta");

    expect(dela.statusCode).toBe(404);
    expect(inexistente.statusCode).toBe(404);
    expect(minha.statusCode).toBe(204);
    expect(naDesconectada.statusCode).toBe(401);
    expect(await prisma().sessao.count({ where: { id: idDaOutra } })).toBe(1);
  });

  it("um id que não é identificador válido: 400", async () => {
    const quem = await entrarComo("editor");

    const resposta = await chamar(quem, "DELETE", "/minha-conta/sessoes/nao-e-um-uuid");

    expect(resposta.statusCode).toBe(400);
  });

  it("'sair de todos os outros' (204) mantém só a atual", async () => {
    const atual = await entrarComo("editor");
    const outra = await entrarCom(atual.id, atual.email);

    const resposta = await chamar(atual, "DELETE", "/minha-conta/sessoes");

    expect(resposta.statusCode).toBe(204);
    expect((await chamar(atual, "GET", "/minha-conta")).statusCode).toBe(200);
    expect((await chamar(outra, "GET", "/minha-conta")).statusCode).toBe(401);
  });

  it("desconectar a PRÓPRIA sessão atual limpa o cookie", async () => {
    const atual = await entrarComo("editor");
    const idDaAtual = (await prisma().sessao.findFirstOrThrow({ where: { usuarioId: atual.id } })).id;

    const resposta = await chamar(atual, "DELETE", `/minha-conta/sessoes/${idDaAtual}`);

    expect(resposta.statusCode).toBe(204);
    expect(String(resposta.headers["set-cookie"])).toMatch(/Max-Age=0/i);
    expect((await chamar(atual, "GET", "/minha-conta")).statusCode).toBe(401);
  });
});

describe("POST /confirmar-troca-email (CA1.13d, CA4.7)", () => {
  async function pedirTroca(quem: Sessao, emailNovo: string): Promise<string> {
    await chamar(quem, "PUT", "/minha-conta", { emailNovo, senhaAtual: SENHA });
    await app.filasDeTarefas.esvaziar(5000);
    const mensagem = email.enviadas.findLast((m) => m.para === emailNovo);
    return /#token=([A-Za-z0-9_-]{43})/.exec(mensagem?.texto ?? "")?.[1] ?? "";
  }
  const confirmar = (token: string, cabecalhos: Record<string, string> = { origin: ORIGEM }) =>
    app.inject({ method: "POST", url: `${BASE}/confirmar-troca-email`, headers: cabecalhos, payload: { token } });

  it("204: o e-mail muda, todas as sessões caem, e dá para entrar com o e-mail novo", async () => {
    const quem = await entrarComo("editor");
    const token = await pedirTroca(quem, "confirmado.pela.rota@exemplo.com");

    const resposta = await confirmar(token, { origin: ORIGEM, cookie: `__Host-sessao=${quem.cookie}` });
    const naSessao = await chamar(quem, "GET", "/minha-conta");
    const comONovo = await app.inject({
      method: "POST",
      url: `${BASE}/login`,
      headers: { origin: ORIGEM },
      payload: { email: "confirmado.pela.rota@exemplo.com", senha: SENHA },
    });
    const comOAntigo = await app.inject({
      method: "POST",
      url: `${BASE}/login`,
      headers: { origin: ORIGEM },
      payload: { email: quem.email, senha: SENHA },
    });

    expect(resposta.statusCode).toBe(204);
    expect(String(resposta.headers["set-cookie"] ?? "")).toMatch(/Max-Age=0/i);
    expect(naSessao.statusCode).toBe(401);
    expect(comONovo.statusCode).toBe(200);
    expect(comOAntigo.statusCode).toBe(401);
  });

  it("confirmar num navegador com a sessão de OUTRA pessoa não apaga o cookie dela (CA1.13d)", async () => {
    const quem = await entrarComo("editor");
    const outra = await entrarComo("admin");
    const token = await pedirTroca(quem, "confirmado.noutro.navegador@exemplo.com");

    const resposta = await confirmar(token, { origin: ORIGEM, cookie: `__Host-sessao=${outra.cookie}` });

    expect(resposta.statusCode).toBe(204);
    expect(resposta.headers["set-cookie"]).toBeUndefined();
    expect((await chamar(outra, "GET", "/minha-conta")).statusCode).toBe(200);
  });

  it("confirmar sem cookie de sessão não mexe em cookie nenhum (CA1.13d)", async () => {
    const quem = await entrarComo("editor");
    const token = await pedirTroca(quem, "confirmado.sem.cookie@exemplo.com");

    const resposta = await confirmar(token);

    expect(resposta.statusCode).toBe(204);
    expect(resposta.headers["set-cookie"]).toBeUndefined();
  });

  it("link usado, inexistente ou fora do formato: 400 link_invalido, sempre igual", async () => {
    const quem = await entrarComo("editor");
    const token = await pedirTroca(quem, "usado.uma.vez@exemplo.com");
    await confirmar(token);

    const usado = await confirmar(token);
    const inexistente = await confirmar("A".repeat(43));
    const lixo = await confirmar("abc");

    for (const resposta of [usado, inexistente, lixo]) {
      expect(resposta.statusCode).toBe(400);
      expect(resposta.json()).toMatchObject({ erro: "link_invalido" });
    }
    expect(inexistente.body).toBe(usado.body);
  });

  it("sem Origin: 403 csrf_invalido; corpo com campo desconhecido ou sem token: 400", async () => {
    const sem = await confirmar("A".repeat(43), {});
    const extra = await app.inject({
      method: "POST",
      url: `${BASE}/confirmar-troca-email`,
      headers: { origin: ORIGEM },
      payload: { token: "A".repeat(43), x: 1 },
    });
    const semToken = await app.inject({
      method: "POST",
      url: `${BASE}/confirmar-troca-email`,
      headers: { origin: ORIGEM },
      payload: {},
    });

    expect(sem.statusCode).toBe(403);
    expect(extra.statusCode).toBe(400);
    expect(semToken.statusCode).toBe(400);
  });

  it("se alguém recebeu esse e-mail em convite no meio do caminho: 409 conflito", async () => {
    const quem = await entrarComo("editor");
    const token = await pedirTroca(quem, "disputado.na.rota@exemplo.com");
    await criarUsuarioNoBanco(prisma(), { situacao: "convidado", email: "disputado.na.rota@exemplo.com" });

    const resposta = await confirmar(token);

    expect(resposta.statusCode).toBe(409);
    // O corpo desta rota só tem `token`: o erro não aponta um campo que a tela não tem.
    expect(resposta.json()).toEqual({ erro: "conflito", mensagem: "Este e-mail já está em uso." });
    expect((await chamar(quem, "GET", "/minha-conta")).statusCode).toBe(200);
  });
});

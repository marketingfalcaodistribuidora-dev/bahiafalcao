// Rotas de usuários pelo HTTP, com PostgreSQL real e login de verdade (spec 002, T011; RN3 a RN11, RN21,
// RN26; CA1.7, CA1.9, CA1.10, CA2.2 a CA2.4, CA2.7, CA2.8, CA2.10, CA3.2, CA3.6, CA5.6): só o Administrador
// entra (o Editor recebe 403 em todas), toda escrita pede Origin e token CSRF, a entrada é estrita, o `{id}`
// é validado e a saída tem lista fechada de campos.
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { montarApp } from "../../../src/app.js";
import { criarAutenticacao } from "../../../src/modules/auth/autenticacao.js";
import { FilaDeHash } from "../../../src/modules/auth/fila-de-hash.js";
import { criarHashFalso, gerarHash } from "../../../src/modules/auth/senha.js";
import { EmailDeMemoria } from "../../../src/modules/email/memoria.js";
import { criarBanco, type Banco } from "../../../src/shared/banco.js";
import { configuracaoDeTeste } from "../../unit/app/apoio-app.js";
import { criarBancoDoArquivo, type BancoDoArquivo } from "../../apoio/banco.js";
import { AGORA_DE_TESTE, criarUsuarioNoBanco } from "../../apoio/fabricas.js";

const SENHA = "Cavalo-Azul-7Lua";
const ORIGEM = "https://admin.exemplo.com.br";
const BASE = "/api/admin";
const ID_QUE_NAO_EXISTE = "00000000-0000-4000-8000-000000000000";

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
  const configuracao = { ...base, acesso: { ...base.acesso, origensDaAdmin: [ORIGEM], limiteAcessoPorIp: 1000 } };
  email = new EmailDeMemoria();
  const relogio = { agora: () => AGORA_DE_TESTE.getTime() };
  app = await montarApp({
    configuracao: { ...configuracao, limiteGeralPorMinuto: 10_000 },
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

const pessoa = (papel: "admin" | "editor", ajustes: Parameters<typeof criarUsuarioNoBanco>[1] = {}) =>
  criarUsuarioNoBanco(prisma(), { papel, senhaHash: hashDaSenha, ...ajustes });

interface Sessao {
  cabecalhos: Record<string, string>;
  id: string;
  cookie: string;
}

/** Entra de verdade pelo login e devolve os cabeçalhos de quem escreve (cookie, Origin e token CSRF). */
async function entrarComo(papel: "admin" | "editor"): Promise<Sessao> {
  const usuario = await pessoa(papel);
  const resposta = await app.inject({
    method: "POST",
    url: `${BASE}/login`,
    headers: { origin: ORIGEM },
    payload: { email: usuario.email, senha: SENHA },
  });
  const bruto = resposta.headers["set-cookie"];
  const linha = String((Array.isArray(bruto) ? bruto : [bruto])[0]);
  const cookie = /__Host-sessao=([^;]*)/.exec(linha)?.[1] ?? "";
  const { csrfToken } = resposta.json<{ csrfToken: string }>();
  return {
    id: usuario.id,
    cookie,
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

let convites = 0;
const convite = (ajustes: Record<string, unknown> = {}) => ({
  nome: "Ana Souza",
  email: `ana${String((convites += 1))}@exemplo.com`,
  papel: "editor",
  ...ajustes,
});

/** As 9 rotas de usuários, com o corpo mínimo que cada uma aceita. */
const ROTAS: {
  nome: string;
  metodo: "GET" | "POST" | "PUT" | "DELETE";
  url: (id: string) => string;
  corpo?: Record<string, unknown>;
}[] = [
  { nome: "GET /usuarios", metodo: "GET", url: () => "/usuarios" },
  { nome: "POST /usuarios", metodo: "POST", url: () => "/usuarios", corpo: convite() },
  { nome: "PUT /usuarios/{id}", metodo: "PUT", url: (id) => `/usuarios/${id}`, corpo: { nome: "Nome Novo" } },
  {
    nome: "DELETE /usuarios/{id}",
    metodo: "DELETE",
    url: (id) => `/usuarios/${id}`,
    corpo: { confirmacao: "EXCLUIR" },
  },
  { nome: "POST /usuarios/{id}/reenviar-convite", metodo: "POST", url: (id) => `/usuarios/${id}/reenviar-convite` },
  { nome: "POST /usuarios/{id}/desativar", metodo: "POST", url: (id) => `/usuarios/${id}/desativar` },
  { nome: "POST /usuarios/{id}/reativar", metodo: "POST", url: (id) => `/usuarios/${id}/reativar` },
  { nome: "POST /usuarios/{id}/desbloquear", metodo: "POST", url: (id) => `/usuarios/${id}/desbloquear` },
];

describe("quem pode (CA3.1, CA3.2, CA3.6)", () => {
  it.each(ROTAS)("$nome: anônimo recebe 401", async ({ metodo, url, corpo }) => {
    const resposta = await chamar(null, metodo, url(ID_QUE_NAO_EXISTE), corpo, { origin: ORIGEM });

    expect(resposta.statusCode).toBe(401);
    expect(resposta.json()).toMatchObject({ erro: "nao_autenticado" });
  });

  it.each(ROTAS)(
    "$nome: o Editor recebe 403 sem_permissao, mesmo com sessão, Origin e token certos",
    async ({ metodo, url, corpo }) => {
      const editor = await entrarComo("editor");

      const resposta = await chamar(editor, metodo, url(ID_QUE_NAO_EXISTE), corpo);

      expect(resposta.statusCode).toBe(403);
      expect(resposta.json()).toMatchObject({ erro: "sem_permissao" });
    },
  );

  it.each(ROTAS.filter((rota) => rota.metodo !== "GET"))(
    "$nome: o Administrador sem o token CSRF recebe 403 csrf_invalido (papel certo, sem token)",
    async ({ metodo, url, corpo }) => {
      const adm = await entrarComo("admin");
      const semToken = Object.fromEntries(Object.entries(adm.cabecalhos).filter(([nome]) => nome !== "x-csrf-token"));

      const resposta = await chamar(adm, metodo, url(ID_QUE_NAO_EXISTE), corpo, semToken);

      expect(resposta.statusCode).toBe(403);
      expect(resposta.json()).toMatchObject({ erro: "csrf_invalido" });
    },
  );
});

describe("GET /usuarios (CA1.15, CA2.10, CA5.6)", () => {
  it("devolve { itens, total, pagina } com a lista fechada de campos", async () => {
    const adm = await entrarComo("admin");

    const resposta = await chamar(adm, "GET", "/usuarios");

    expect(resposta.statusCode).toBe(200);
    const corpo = resposta.json<{ itens: Record<string, unknown>[]; total: number; pagina: number }>();
    expect(corpo.pagina).toBe(1);
    expect(corpo.total).toBeGreaterThanOrEqual(1);
    expect(corpo.itens.length).toBeLessThanOrEqual(25);
    expect(Object.keys(corpo.itens[0] ?? {}).sort()).toEqual(
      ["criadoEm", "email", "id", "nome", "papel", "situacao", "ultimoAcesso"].sort(),
    );
    expect(resposta.body).not.toMatch(/senha|hash|tentativas|bloqueado_ate|convidado_por|convidadoPor/i);
  });

  it("filtra por situação e pagina", async () => {
    const adm = await entrarComo("admin");
    await pessoa("editor", { situacao: "desativado" });

    const resposta = await chamar(adm, "GET", "/usuarios?situacao=desativado&pagina=1");

    const corpo = resposta.json<{ itens: { situacao: string }[] }>();
    expect(resposta.statusCode).toBe(200);
    expect(corpo.itens.length).toBeGreaterThanOrEqual(1);
    expect(corpo.itens.every((u) => u.situacao === "desativado")).toBe(true);
  });

  it.each(["pagina=0", "pagina=1001", "pagina=abc", "pagina=1.5", "situacao=excluido", "situacao=qualquer", "x=1"])(
    "consulta inválida (%s): 400",
    async (consulta) => {
      const adm = await entrarComo("admin");

      const resposta = await chamar(adm, "GET", `/usuarios?${consulta}`);

      expect(resposta.statusCode).toBe(400);
      expect(resposta.json()).toMatchObject({ erro: "validacao" });
    },
  );
});

describe("POST /usuarios (CA1.7, CA2.2 a CA2.4, CA2.8, CA6.1)", () => {
  it("201 com o usuário (convite pendente) e o link só nesta resposta; o e-mail sai", async () => {
    const adm = await entrarComo("admin");
    const corpo = convite({ nome: "Bia Lima", email: "  Bia.Lima@Exemplo.com ", papel: "admin" });

    const resposta = await chamar(adm, "POST", "/usuarios", corpo);

    expect(resposta.statusCode).toBe(201);
    const saida = resposta.json<{
      usuario: Record<string, unknown>;
      convite: { emailEnviado: boolean; link: string };
    }>();
    expect(saida.usuario).toMatchObject({
      nome: "Bia Lima",
      email: "bia.lima@exemplo.com",
      papel: "admin",
      situacao: "convite_pendente",
    });
    expect(saida.convite.emailEnviado).toBe(true);
    expect(saida.convite.link).toMatch(/\/primeiro-acesso#token=[A-Za-z0-9_-]{43}$/);
    expect(email.enviadas.at(-1)).toMatchObject({ para: "bia.lima@exemplo.com" });
    expect(resposta.body).not.toMatch(/senha|hash/i);
  });

  it.each([
    ["nome vazio", { nome: "" }, "nome"],
    ["nome com mais de 120 caracteres", { nome: "a".repeat(121) }, "nome"],
    ["nome com quebra de linha", { nome: "Ana\nBcc: x@y.com" }, "nome"],
    ["nome com endereço", { nome: "veja http://exemplo.com" }, "nome"],
    ["nome com www.", { nome: "www.exemplo.com" }, "nome"],
    ["nome com caractere de formato (bidi)", { nome: "Ana\u202eSouza" }, "nome"],
    ["e-mail sem arroba", { email: "ana.exemplo.com" }, "email"],
    ["e-mail fora de ASCII", { email: "anã@exemplo.com" }, "email"],
    ["e-mail com mais de 254 caracteres", { email: `${"a".repeat(250)}@exemplo.com` }, "email"],
    ["papel desconhecido", { papel: "dono" }, "papel"],
  ])("%s: 400 apontando o campo, sem repetir o valor", async (_caso, ajuste, campo) => {
    const adm = await entrarComo("admin");

    const resposta = await chamar(adm, "POST", "/usuarios", convite(ajuste));

    expect(resposta.statusCode).toBe(400);
    expect(resposta.json()).toMatchObject({ erro: "validacao", campos: { [campo]: expect.any(String) } });
    for (const valor of Object.values(ajuste)) {
      if (typeof valor === "string" && valor.length > 4) expect(resposta.body).not.toContain(valor);
    }
  });

  it.each([
    ["campo desconhecido (situacao)", { situacao: "ativo" }],
    ["campo desconhecido (senha)", { senha: "Cavalo-Azul-7Lua" }],
    ["constructor", { constructor: { x: 1 } }],
  ])("%s: 400", async (_caso, extra) => {
    const adm = await entrarComo("admin");

    const resposta = await chamar(adm, "POST", "/usuarios", { ...convite(), ...extra });

    expect(resposta.statusCode).toBe(400);
  });

  it("__proto__ no corpo: 400", async () => {
    const adm = await entrarComo("admin");

    const resposta = await app.inject({
      method: "POST",
      url: `${BASE}/usuarios`,
      headers: { ...adm.cabecalhos, "content-type": "application/json" },
      payload: '{"nome":"Ana Souza","email":"a1@exemplo.com","papel":"editor","__proto__":{"admin":true}}',
    });

    expect(resposta.statusCode).toBe(400);
  });

  it("e-mail repetido (inclusive de desativado): 409 conflito no campo email", async () => {
    const adm = await entrarComo("admin");
    const desativado = await pessoa("editor", { situacao: "desativado" });

    const resposta = await chamar(adm, "POST", "/usuarios", convite({ email: desativado.email }));

    expect(resposta.statusCode).toBe(409);
    expect(resposta.json()).toMatchObject({ erro: "conflito", campos: { email: expect.any(String) } });
  });
});

describe("PUT, DELETE e as ações em /usuarios/{id} (CA1.9, CA1.10, CA2.7, CA2.10, CA3.8)", () => {
  it.each(ROTAS.filter((rota) => rota.url("x") !== "/usuarios"))(
    "$nome: um {id} que não é identificador válido recebe 400",
    async ({ metodo, url, corpo }) => {
      const adm = await entrarComo("admin");

      const resposta = await chamar(adm, metodo, url("nao-e-um-uuid"), corpo);

      expect(resposta.statusCode).toBe(400);
    },
  );

  it("PUT muda o nome e o papel de outra pessoa; campo desconhecido (email, situacao) é 400", async () => {
    const adm = await entrarComo("admin");
    const alvo = await pessoa("editor");

    const ok = await chamar(adm, "PUT", `/usuarios/${alvo.id}`, { nome: "Nome Novo", papel: "admin" });
    const ruim = await chamar(adm, "PUT", `/usuarios/${alvo.id}`, { nome: "Outro Nome", email: "x@y.com" });
    const vazio = await chamar(adm, "PUT", `/usuarios/${alvo.id}`, {});

    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ usuario: { id: alvo.id, nome: "Nome Novo", papel: "admin" } });
    expect(ruim.statusCode).toBe(400);
    expect(vazio.statusCode).toBe(400);
  });

  it("o Administrador não rebaixa, desativa nem exclui a si mesmo: 409 acao_nao_permitida", async () => {
    const adm = await entrarComo("admin");

    const rebaixar = await chamar(adm, "PUT", `/usuarios/${adm.id}`, { papel: "editor" });
    const desativar = await chamar(adm, "POST", `/usuarios/${adm.id}/desativar`);
    const excluir = await chamar(adm, "DELETE", `/usuarios/${adm.id}`, { confirmacao: "EXCLUIR" });

    for (const resposta of [rebaixar, desativar, excluir]) {
      expect(resposta.statusCode).toBe(409);
      expect(resposta.json()).toMatchObject({ erro: "acao_nao_permitida" });
    }
  });

  it("desativar derruba a sessão da pessoa na próxima requisição, e reativar permite entrar de novo", async () => {
    const adm = await entrarComo("admin");
    const editor = await entrarComo("editor");
    const antes = await chamar(editor, "GET", "/usuarios");

    const desativou = await chamar(adm, "POST", `/usuarios/${editor.id}/desativar`);
    const depois = await chamar(editor, "GET", "/usuarios");
    const reativou = await chamar(adm, "POST", `/usuarios/${editor.id}/reativar`);

    expect(antes.statusCode).toBe(403);
    expect(desativou.statusCode).toBe(200);
    expect(desativou.json()).toMatchObject({ usuario: { situacao: "desativado" } });
    expect(depois.statusCode).toBe(401);
    expect(depois.json()).toMatchObject({ erro: "sessao_expirada" });
    expect(reativou.json()).toMatchObject({ usuario: { situacao: "ativo" } });
    expect(await prisma().sessao.count({ where: { usuarioId: editor.id } })).toBe(0);
  });

  it("agir sobre outra pessoa não mexe no cookie do próprio Administrador", async () => {
    const adm = await entrarComo("admin");
    const alvo = await pessoa("editor");

    const resposta = await chamar(adm, "POST", `/usuarios/${alvo.id}/desativar`);

    const cookie = String(resposta.headers["set-cookie"] ?? "");
    expect(cookie).not.toMatch(/Max-Age=0/i);
  });

  it("DELETE só com a confirmação EXCLUIR (corpo estrito), e a pessoa some da lista (404 depois)", async () => {
    const adm = await entrarComo("admin");
    const alvo = await pessoa("editor");

    const sem = await chamar(adm, "DELETE", `/usuarios/${alvo.id}`, {});
    const errada = await chamar(adm, "DELETE", `/usuarios/${alvo.id}`, { confirmacao: "excluir" });
    const extra = await chamar(adm, "DELETE", `/usuarios/${alvo.id}`, { confirmacao: "EXCLUIR", x: 1 });
    const certa = await chamar(adm, "DELETE", `/usuarios/${alvo.id}`, { confirmacao: "EXCLUIR" });
    const depois = await chamar(adm, "POST", `/usuarios/${alvo.id}/desativar`);

    expect([sem.statusCode, errada.statusCode, extra.statusCode]).toEqual([400, 400, 400]);
    expect(certa.statusCode).toBe(204);
    expect(certa.body).toBe("");
    expect(depois.statusCode).toBe(404);
    expect(depois.json()).toMatchObject({ erro: "nao_encontrado" });
  });

  it("reenviar convite: 200 com o link novo para quem tem convite pendente; 409 para quem já tem senha", async () => {
    const adm = await entrarComo("admin");
    const novo = await chamar(adm, "POST", "/usuarios", convite());
    const { usuario } = novo.json<{ usuario: { id: string } }>();
    const ativo = await pessoa("editor");

    const reenviou = await chamar(adm, "POST", `/usuarios/${usuario.id}/reenviar-convite`);
    const recusado = await chamar(adm, "POST", `/usuarios/${ativo.id}/reenviar-convite`);

    expect(reenviou.statusCode).toBe(200);
    expect(reenviou.json()).toMatchObject({
      convite: { emailEnviado: true, link: expect.stringMatching(/#token=/) as string },
    });
    expect(recusado.statusCode).toBe(409);
  });

  it("desbloquear: zera o bloqueio; com `enviarLinkDeSenha` manda o link por e-mail e nunca o devolve", async () => {
    const adm = await entrarComo("admin");
    const bloqueada = await pessoa("editor", {
      tentativasFalhas: 5,
      bloqueadoAte: new Date(AGORA_DE_TESTE.getTime() + 3_600_000),
    });

    const resposta = await chamar(adm, "POST", `/usuarios/${bloqueada.id}/desbloquear`, { enviarLinkDeSenha: true });
    await app.filasDeTarefas.esvaziar(5000);
    const campo = await chamar(adm, "POST", `/usuarios/${bloqueada.id}/desbloquear`, { enviarLinkDeSenha: "sim" });
    const extra = await chamar(adm, "POST", `/usuarios/${bloqueada.id}/desbloquear`, { x: 1 });

    expect(resposta.statusCode).toBe(200);
    expect(resposta.json()).toMatchObject({ usuario: { id: bloqueada.id, situacao: "ativo" } });
    expect(resposta.body).not.toMatch(/token=/);
    expect(email.enviadas.at(-1)).toMatchObject({
      para: bloqueada.email,
      assunto: "Redefinição de senha da administração Falcão",
    });
    expect(campo.statusCode).toBe(400);
    expect(extra.statusCode).toBe(400);
  });

  it("id de quem não existe: 404 em tudo", async () => {
    const adm = await entrarComo("admin");

    const respostas = await Promise.all([
      chamar(adm, "PUT", `/usuarios/${ID_QUE_NAO_EXISTE}`, { nome: "Nome Novo" }),
      chamar(adm, "POST", `/usuarios/${ID_QUE_NAO_EXISTE}/desativar`),
      chamar(adm, "POST", `/usuarios/${ID_QUE_NAO_EXISTE}/reativar`),
      chamar(adm, "POST", `/usuarios/${ID_QUE_NAO_EXISTE}/desbloquear`),
      chamar(adm, "POST", `/usuarios/${ID_QUE_NAO_EXISTE}/reenviar-convite`),
      chamar(adm, "DELETE", `/usuarios/${ID_QUE_NAO_EXISTE}`, { confirmacao: "EXCLUIR" }),
    ]);

    for (const resposta of respostas) expect(resposta.statusCode).toBe(404);
  });
});

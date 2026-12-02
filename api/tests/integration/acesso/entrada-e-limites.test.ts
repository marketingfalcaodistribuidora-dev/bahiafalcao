// Entrada e limites das rotas de acesso, pelo HTTP e com o PostgreSQL real (spec 002, T014; RN22; CA5.3):
// o limite por IP (`LIMITE_ACESSO_POR_IP`, aqui 3 por 15 minutos) vale ANTES de qualquer hash em todas as rotas
// que calculam hash ou consomem um link: login, "esqueci a senha", aceitar convite, redefinir, confirmar a troca
// de e-mail e, desde o review-gate C, as duas de Minha conta que conferem a senha atual (trocar a senha e pedir a
// troca de e-mail): com a senha certa, uma pessoa sozinha ocupava o teto global de hashes.
// Cada rota é chamada de um IP próprio; as sessões do teste nascem de outro IP (o do preparo).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { emitirToken } from "../../../src/modules/auth/tokens.js";
import { BASE, NOVA_SENHA, ORIGEM, SENHA, montarAppDeAcesso, type AppDeAcesso } from "../../apoio/app-de-acesso.js";
import { AGORA_DE_TESTE, criarUsuarioNoBanco } from "../../apoio/fabricas.js";

const LIMITE = 3;
const HORA = 60 * 60 * 1000;
const LINK_QUE_NAO_EXISTE = "A".repeat(43);

let api: AppDeAcesso;
const prisma = () => api.banco.administracao;

beforeAll(async () => {
  api = await montarAppDeAcesso({ acesso: { limiteAcessoPorIp: LIMITE } });
});
afterAll(() => api.fechar());

async function linkDe(usuarioId: string, tipo: "convite" | "redefinir_senha" | "trocar_email") {
  const { token } = await prisma().$transaction((tx) =>
    emitirToken(tx, {
      usuarioId,
      tipo,
      validadeMs: HORA,
      agora: AGORA_DE_TESTE,
      ...(tipo === "trocar_email" && { emailNovo: "endereco.novo.do.limite@exemplo.com" }),
    }),
  );
  return token;
}

/** Chama a rota `LIMITE` vezes com um pedido que não calcula hash (o que conta é a rota e o IP). */
async function gastarOLimite(ip: string, metodo: "POST" | "PUT", url: string, corpo: object, cabecalhos: object) {
  for (let vez = 0; vez < LIMITE; vez++) {
    await api.app.inject({ method: metodo, url, remoteAddress: ip, headers: { ...cabecalhos }, payload: corpo });
  }
}

describe("limite por IP antes de qualquer hash (CA5.3, RN22)", () => {
  it("login: passou do limite, 429 muitas_requisicoes sem calcular hash, mesmo com a senha certa", async () => {
    const pessoa = await criarUsuarioNoBanco(prisma(), { senhaHash: api.hashDaSenha });
    await gastarOLimite("203.0.113.11", "POST", `${BASE}/login`, {}, { origin: ORIGEM });
    const hashesAntes = api.hashes();

    const resposta = await api.app.inject({
      method: "POST",
      url: `${BASE}/login`,
      remoteAddress: "203.0.113.11",
      headers: { origin: ORIGEM },
      payload: { email: pessoa.email, senha: SENHA },
    });

    expect(resposta.statusCode).toBe(429);
    expect(resposta.json()).toMatchObject({ erro: "muitas_requisicoes" });
    expect(api.hashes()).toBe(hashesAntes);
  });

  it("esqueci a senha: passou do limite, 429 e nenhum link nasce", async () => {
    const pessoa = await criarUsuarioNoBanco(prisma(), { senhaHash: api.hashDaSenha });
    await gastarOLimite("203.0.113.12", "POST", `${BASE}/esqueci-senha`, {}, { origin: ORIGEM });

    const resposta = await api.app.inject({
      method: "POST",
      url: `${BASE}/esqueci-senha`,
      remoteAddress: "203.0.113.12",
      headers: { origin: ORIGEM },
      payload: { email: pessoa.email },
    });
    await api.app.filasDeTarefas.esvaziar(5000);

    expect(resposta.statusCode).toBe(429);
    expect(await prisma().token.count({ where: { usuarioId: pessoa.id } })).toBe(0);
  });

  it.each([
    { rota: "aceitar-convite", tipo: "convite", ip: "203.0.113.13", ativa: false },
    { rota: "redefinir-senha", tipo: "redefinir_senha", ip: "203.0.113.14", ativa: true },
  ] as const)("$rota: passou do limite, 429 sem hash e o link continua vivo", async ({ rota, tipo, ip, ativa }) => {
    const pessoa = await criarUsuarioNoBanco(
      prisma(),
      ativa ? { senhaHash: api.hashDaSenha } : { situacao: "convidado" },
    );
    const token = await linkDe(pessoa.id, tipo);
    const naoExiste = { token: LINK_QUE_NAO_EXISTE, senha: NOVA_SENHA };
    await gastarOLimite(ip, "POST", `${BASE}/${rota}`, naoExiste, { origin: ORIGEM });
    const hashesAntes = api.hashes();

    const resposta = await api.app.inject({
      method: "POST",
      url: `${BASE}/${rota}`,
      remoteAddress: ip,
      headers: { origin: ORIGEM },
      payload: { token, senha: NOVA_SENHA },
    });

    expect(resposta.statusCode).toBe(429);
    expect(api.hashes()).toBe(hashesAntes);
    expect(await prisma().token.count({ where: { usuarioId: pessoa.id, usadoEm: null } })).toBe(1);
  });

  it("confirmar a troca de e-mail: passou do limite, 429 e o e-mail não muda", async () => {
    const pessoa = await criarUsuarioNoBanco(prisma(), { senhaHash: api.hashDaSenha });
    const token = await linkDe(pessoa.id, "trocar_email");
    await gastarOLimite(
      "203.0.113.15",
      "POST",
      `${BASE}/confirmar-troca-email`,
      { token: LINK_QUE_NAO_EXISTE },
      { origin: ORIGEM },
    );

    const resposta = await api.app.inject({
      method: "POST",
      url: `${BASE}/confirmar-troca-email`,
      remoteAddress: "203.0.113.15",
      headers: { origin: ORIGEM },
      payload: { token },
    });

    expect(resposta.statusCode).toBe(429);
    expect((await prisma().usuario.findUniqueOrThrow({ where: { id: pessoa.id } })).email).toBe(pessoa.email);
  });

  it("trocar a senha (Minha conta): passou do limite, 429 sem hash, mesmo com a senha atual certa", async () => {
    const quem = await api.entrarComo("editor");
    const senhaNovaFraca = { senhaAtual: SENHA, senhaNova: "abc" };
    await gastarOLimite("203.0.113.16", "PUT", `${BASE}/minha-conta/senha`, senhaNovaFraca, quem.cabecalhos);
    const hashesAntes = api.hashes();

    const resposta = await api.app.inject({
      method: "PUT",
      url: `${BASE}/minha-conta/senha`,
      remoteAddress: "203.0.113.16",
      headers: quem.cabecalhos,
      payload: { senhaAtual: SENHA, senhaNova: NOVA_SENHA },
    });

    expect(resposta.statusCode).toBe(429);
    expect(resposta.json()).toMatchObject({ erro: "muitas_requisicoes" });
    expect(api.hashes()).toBe(hashesAntes);
  });

  it("pedir a troca de e-mail (Minha conta): passou do limite, 429 sem hash e nenhum link nasce", async () => {
    const quem = await api.entrarComo("editor");
    const senhaErrada = { emailNovo: "pedido.no.limite@exemplo.com", senhaAtual: "Senha-Errada-1" };
    await gastarOLimite("203.0.113.17", "PUT", `${BASE}/minha-conta`, senhaErrada, quem.cabecalhos);
    const hashesAntes = api.hashes();

    const resposta = await api.app.inject({
      method: "PUT",
      url: `${BASE}/minha-conta`,
      remoteAddress: "203.0.113.17",
      headers: quem.cabecalhos,
      payload: { emailNovo: "pedido.no.limite@exemplo.com", senhaAtual: SENHA },
    });

    expect(resposta.statusCode).toBe(429);
    expect(api.hashes()).toBe(hashesAntes);
    expect(await prisma().token.count({ where: { usuarioId: quem.usuarioId, tipo: "trocar_email" } })).toBe(0);
  });

  it("trocar só o nome (sem hash) não conta no limite nem é barrado por ele", async () => {
    const quem = await api.entrarComo("editor");
    const senhaErrada = { emailNovo: "outro.pedido.no.limite@exemplo.com", senhaAtual: "Senha-Errada-1" };
    await gastarOLimite("203.0.113.20", "PUT", `${BASE}/minha-conta`, senhaErrada, quem.cabecalhos);

    const respostas = [];
    for (let vez = 0; vez <= LIMITE; vez++) {
      respostas.push(
        await api.app.inject({
          method: "PUT",
          url: `${BASE}/minha-conta`,
          remoteAddress: "203.0.113.20",
          headers: quem.cabecalhos,
          payload: { nome: `Nome Trocado ${String(vez)}` },
        }),
      );
    }

    expect(respostas.map((resposta) => resposta.statusCode)).toEqual([200, 200, 200, 200]);
  });

  it("o limite é de cada IP: outro IP, com a mesma sessão, continua sendo atendido", async () => {
    const quem = await api.entrarComo("editor");
    const senhaErrada = { emailNovo: "mais.um.pedido@exemplo.com", senhaAtual: "Senha-Errada-1" };
    await gastarOLimite("203.0.113.18", "PUT", `${BASE}/minha-conta`, senhaErrada, quem.cabecalhos);

    const deOutroIp = await api.app.inject({
      method: "PUT",
      url: `${BASE}/minha-conta`,
      remoteAddress: "203.0.113.19",
      headers: quem.cabecalhos,
      payload: { emailNovo: "mais.um.pedido@exemplo.com", senhaAtual: SENHA },
    });

    expect(deOutroIp.statusCode).toBe(200);
  });
});

// Entrada (CA2.8, CA5.4): em toda rota com corpo, campo desconhecido, `__proto__` e `constructor` são recusados
// com 400, sem repetir o valor enviado; nome até 120, e-mail até 254 e senha até 128 caracteres, e corpo até
// 10 KB (413), tudo antes de qualquer hash. Cada pedido vem de um IP próprio, para o limite por IP não interferir.
const NINGUEM = "00000000-0000-4000-8000-000000000000";
const VALOR_MARCADO = "valor-marcado-que-nao-volta";
let ipDaVez = 0;
const umIpNovo = () => `192.0.2.${String((ipDaVez += 1) % 250)}`;

/** As rotas de escrita com corpo, cada uma com um corpo válido de base e quem a chama. */
const ROTAS_COM_CORPO = [
  { rota: "POST /login", url: "/login", logada: false, base: { email: "a@exemplo.com", senha: SENHA } },
  { rota: "POST /esqueci-senha", url: "/esqueci-senha", logada: false, base: { email: "a@exemplo.com" } },
  {
    rota: "POST /redefinir-senha",
    url: "/redefinir-senha",
    logada: false,
    base: { token: LINK_QUE_NAO_EXISTE, senha: NOVA_SENHA },
  },
  {
    rota: "POST /aceitar-convite",
    url: "/aceitar-convite",
    logada: false,
    base: { token: LINK_QUE_NAO_EXISTE, senha: NOVA_SENHA },
  },
  {
    rota: "POST /confirmar-troca-email",
    url: "/confirmar-troca-email",
    logada: false,
    base: { token: LINK_QUE_NAO_EXISTE },
  },
  { rota: "POST /logout", url: "/logout", logada: false, base: {} },
  { rota: "PUT /minha-conta", url: "/minha-conta", logada: true, base: { nome: "Nome Novo" } },
  {
    rota: "PUT /minha-conta/senha",
    url: "/minha-conta/senha",
    logada: true,
    base: { senhaAtual: SENHA, senhaNova: NOVA_SENHA },
  },
  { rota: "DELETE /minha-conta/sessoes", url: "/minha-conta/sessoes", logada: true, base: {} },
  { rota: "DELETE /minha-conta/sessoes/{id}", url: `/minha-conta/sessoes/${NINGUEM}`, logada: true, base: {} },
  {
    rota: "POST /usuarios",
    url: "/usuarios",
    logada: true,
    base: { nome: "Pessoa Nova", email: "nova@exemplo.com", papel: "editor" },
  },
  { rota: "PUT /usuarios/{id}", url: `/usuarios/${NINGUEM}`, logada: true, base: { nome: "Nome Novo" } },
  { rota: "DELETE /usuarios/{id}", url: `/usuarios/${NINGUEM}`, logada: true, base: { confirmacao: "EXCLUIR" } },
  {
    rota: "POST /usuarios/{id}/reenviar-convite",
    url: `/usuarios/${NINGUEM}/reenviar-convite`,
    logada: true,
    base: {},
  },
  { rota: "POST /usuarios/{id}/desativar", url: `/usuarios/${NINGUEM}/desativar`, logada: true, base: {} },
  { rota: "POST /usuarios/{id}/reativar", url: `/usuarios/${NINGUEM}/reativar`, logada: true, base: {} },
  {
    rota: "POST /usuarios/{id}/desbloquear",
    url: `/usuarios/${NINGUEM}/desbloquear`,
    logada: true,
    base: { enviarLinkDeSenha: false },
  },
] as const;

describe("entrada recusada antes de qualquer trabalho (CA2.8, CA5.4)", () => {
  let cabecalhosDoAdmin: Record<string, string>;
  beforeAll(async () => {
    cabecalhosDoAdmin = (await api.entrarComo("admin")).cabecalhos;
  });

  const metodoDe = (rota: string) => rota.split(" ")[0] as "POST" | "PUT" | "DELETE";
  const enviar = (entrada: (typeof ROTAS_COM_CORPO)[number], payload: string | object) =>
    api.app.inject({
      method: metodoDe(entrada.rota),
      url: `${BASE}${entrada.url}`,
      remoteAddress: umIpNovo(),
      headers: { ...(entrada.logada ? cabecalhosDoAdmin : { origin: ORIGEM }), "content-type": "application/json" },
      payload,
    });

  it("são 17 rotas de escrita com corpo", () => {
    expect(ROTAS_COM_CORPO).toHaveLength(17);
  });

  it.each(ROTAS_COM_CORPO)("$rota: campo desconhecido é 400, sem repetir o valor", async (entrada) => {
    const hashesAntes = api.hashes();

    const resposta = await enviar(entrada, { ...entrada.base, campoExtra: VALOR_MARCADO });

    expect(resposta.statusCode).toBe(400);
    expect(resposta.json()).toMatchObject({ erro: "validacao" });
    expect(resposta.body).not.toContain(VALOR_MARCADO);
    expect(api.hashes()).toBe(hashesAntes);
  });

  it.each(ROTAS_COM_CORPO)("$rota: __proto__ e constructor no corpo são 400 validacao", async (entrada) => {
    const corpo = JSON.stringify(entrada.base).slice(1, -1);
    const comProto = `{${corpo}${corpo ? "," : ""}"__proto__":{"papel":"admin"}}`;
    const comConstructor = `{${corpo}${corpo ? "," : ""}"constructor":{"prototype":{"papel":"admin"}}}`;

    const respostas = [await enviar(entrada, comProto), await enviar(entrada, comConstructor)];

    expect(respostas.map((resposta) => [resposta.statusCode, resposta.json<{ erro: string }>().erro])).toEqual([
      [400, "validacao"],
      [400, "validacao"],
    ]);
  });

  it.each(ROTAS_COM_CORPO)("$rota: corpo acima de 10 KB é 413, sem calcular hash", async (entrada) => {
    const hashesAntes = api.hashes();

    const resposta = await enviar(entrada, { ...entrada.base, enchimento: "x".repeat(10 * 1024) });

    expect(resposta.statusCode).toBe(413);
    expect(resposta.json()).toMatchObject({ erro: "muito_grande" });
    expect(api.hashes()).toBe(hashesAntes);
  });

  const NOME_LONGO = "N".repeat(121);
  const EMAIL_LONGO = `${"e".repeat(243)}@exemplo.com`;
  const SENHA_LONGA = `Aa1${"x".repeat(126)}`;
  it.each([
    ["POST /login", "email", { email: EMAIL_LONGO, senha: SENHA }],
    ["POST /login", "senha", { email: "a@exemplo.com", senha: SENHA_LONGA }],
    ["POST /esqueci-senha", "email", { email: EMAIL_LONGO }],
    ["POST /redefinir-senha", "senha", { token: LINK_QUE_NAO_EXISTE, senha: SENHA_LONGA }],
    ["POST /aceitar-convite", "senha", { token: LINK_QUE_NAO_EXISTE, senha: SENHA_LONGA }],
    ["PUT /minha-conta", "nome", { nome: NOME_LONGO }],
    ["PUT /minha-conta", "emailNovo", { emailNovo: EMAIL_LONGO, senhaAtual: SENHA }],
    ["PUT /minha-conta", "senhaAtual", { emailNovo: "b@exemplo.com", senhaAtual: SENHA_LONGA }],
    ["PUT /minha-conta/senha", "senhaAtual", { senhaAtual: SENHA_LONGA, senhaNova: NOVA_SENHA }],
    ["PUT /minha-conta/senha", "senhaNova", { senhaAtual: SENHA, senhaNova: SENHA_LONGA }],
    ["POST /usuarios", "nome", { nome: NOME_LONGO, email: "c@exemplo.com", papel: "editor" }],
    ["POST /usuarios", "email", { nome: "Pessoa", email: EMAIL_LONGO, papel: "editor" }],
    ["PUT /usuarios/{id}", "nome", { nome: NOME_LONGO }],
  ] as const)("%s: %s acima do limite é 400 no campo, sem calcular hash", async (rota, campo, corpo) => {
    const entrada = ROTAS_COM_CORPO.find((item) => item.rota === rota) ?? ROTAS_COM_CORPO[0];
    const hashesAntes = api.hashes();

    const resposta = await enviar(entrada, corpo);

    expect(resposta.statusCode).toBe(400);
    expect(resposta.json<{ campos: Record<string, string> }>().campos).toHaveProperty(campo);
    expect(api.hashes()).toBe(hashesAntes);
  });

  it("os limites são exatamente 120, 254 e 128: no limite, passa da validação", async () => {
    const pessoa = await criarUsuarioNoBanco(prisma(), { senhaHash: api.hashDaSenha });
    const entrada = ROTAS_COM_CORPO[0];

    const nome = await enviar(ROTAS_COM_CORPO[11], { nome: "N".repeat(120) });
    const email = await enviar(ROTAS_COM_CORPO[1], { email: `${"e".repeat(242)}@exemplo.com` });
    const senha = await enviar(entrada, { email: pessoa.email, senha: `Aa1${"x".repeat(125)}` });

    expect(nome.statusCode).toBe(404);
    expect(email.statusCode).toBe(202);
    expect(senha.statusCode).toBe(401);
  });
});

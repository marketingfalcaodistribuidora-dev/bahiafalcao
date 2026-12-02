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

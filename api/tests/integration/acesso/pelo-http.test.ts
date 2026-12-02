// Comportamentos que já tinham teste no serviço e ganham a prova pelo HTTP, com o PostgreSQL real (spec 002,
// T014; review-gate C):
// - CA1.9: o Editor promovido a Administrador passa a entrar em Usuários com a MESMA sessão, na próxima requisição;
// - CA7.5 (aceite e redefinição): a sessão do cookie que o navegador mandou não é reaproveitada; no aceite, ela é
//   apagada; na redefinição, todas as sessões da pessoa caem (inclusive a desse cookie);
// - CA5.10: o bloqueio por senha atual errada em Minha conta manda o aviso "conta bloqueada", como o do login.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { emitirToken, hashDoToken } from "../../../src/modules/auth/tokens.js";
import { BASE, NOVA_SENHA, ORIGEM, montarAppDeAcesso, type AppDeAcesso } from "../../apoio/app-de-acesso.js";
import { AGORA_DE_TESTE, criarUsuarioNoBanco } from "../../apoio/fabricas.js";

const HORA = 60 * 60 * 1000;

let api: AppDeAcesso;
const prisma = () => api.banco.administracao;

beforeAll(async () => {
  api = await montarAppDeAcesso();
});
afterAll(() => api.fechar());

async function linkDe(usuarioId: string, tipo: "convite" | "redefinir_senha") {
  const { token } = await prisma().$transaction((tx) =>
    emitirToken(tx, { usuarioId, tipo, validadeMs: HORA, agora: AGORA_DE_TESTE }),
  );
  return token;
}

const cookieDa = (resposta: { headers: Record<string, unknown> }) =>
  /__Host-sessao=([^;]*)/.exec(String(resposta.headers["set-cookie"]))?.[1] ?? "";

describe("papel novo na próxima requisição, com a mesma sessão (CA1.9)", () => {
  it("o Editor recebe 403 em Usuários; promovido, a mesma sessão passa a receber 200", async () => {
    const admin = await api.entrarComo("admin");
    const editor = await api.entrarComo("editor");
    const listar = () => api.app.inject({ method: "GET", url: `${BASE}/usuarios`, headers: editor.cabecalhos });

    const antes = await listar();
    await api.app.inject({
      method: "PUT",
      url: `${BASE}/usuarios/${editor.usuarioId}`,
      headers: admin.cabecalhos,
      payload: { papel: "admin" },
    });
    const depois = await listar();

    expect(antes.statusCode).toBe(403);
    expect(depois.statusCode).toBe(200);
  });
});

describe("o cookie que o navegador mandou não é reaproveitado (CA7.5)", () => {
  it("aceitar o convite num navegador com a sessão de outra pessoa: aquela sessão é apagada e nasce outra", async () => {
    const quemEstavaLogado = await api.entrarComo("editor");
    const convidada = await criarUsuarioNoBanco(prisma(), { situacao: "convidado" });

    const resposta = await api.app.inject({
      method: "POST",
      url: `${BASE}/aceitar-convite`,
      headers: { origin: ORIGEM, cookie: `__Host-sessao=${quemEstavaLogado.cookie}` },
      payload: { token: await linkDe(convidada.id, "convite"), senha: NOVA_SENHA },
    });

    expect(resposta.statusCode).toBe(200);
    expect(cookieDa(resposta)).not.toBe(quemEstavaLogado.cookie);
    expect(await prisma().sessao.count({ where: { tokenHash: hashDoToken(quemEstavaLogado.cookie) } })).toBe(0);
    expect(await prisma().sessao.count({ where: { tokenHash: hashDoToken(cookieDa(resposta)) } })).toBe(1);
  });

  it("redefinir a senha num navegador com uma sessão da mesma pessoa: ela cai e nasce outra", async () => {
    const pessoa = await api.entrarComo("editor");

    const resposta = await api.app.inject({
      method: "POST",
      url: `${BASE}/redefinir-senha`,
      headers: { origin: ORIGEM, cookie: `__Host-sessao=${pessoa.cookie}` },
      payload: { token: await linkDe(pessoa.usuarioId, "redefinir_senha"), senha: NOVA_SENHA },
    });

    expect(resposta.statusCode).toBe(200);
    expect(cookieDa(resposta)).not.toBe(pessoa.cookie);
    expect(await prisma().sessao.count({ where: { tokenHash: hashDoToken(pessoa.cookie) } })).toBe(0);
    expect(await prisma().sessao.count({ where: { usuarioId: pessoa.usuarioId } })).toBe(1);
  });
});

describe("bloqueio por Minha conta (CA5.10)", () => {
  it("a quinta senha atual errada bloqueia a conta e manda à pessoa o aviso de conta bloqueada, uma vez", async () => {
    const pessoa = await api.entrarComo("editor");

    const status = [];
    for (let vez = 0; vez < 6; vez++) {
      const resposta = await api.app.inject({
        method: "PUT",
        url: `${BASE}/minha-conta/senha`,
        headers: pessoa.cabecalhos,
        payload: { senhaAtual: "Senha-Errada-1", senhaNova: NOVA_SENHA },
      });
      status.push(resposta.statusCode);
    }
    await api.app.filasDeTarefas.esvaziar(5000);

    expect(status).toEqual([403, 403, 403, 403, 403, 423]);
    const avisos = api.email.enviadas.filter((m) => m.para === pessoa.email && m.assunto.includes("bloqueada"));
    expect(avisos).toHaveLength(1);
  });
});

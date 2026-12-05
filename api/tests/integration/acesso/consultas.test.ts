// Quantas consultas cada leitura faz, pelo HTTP e com o PostgreSQL real (spec 002, T014; plano §1 e §6): a
// autenticação é 1 consulta (sessão + pessoa num JOIN) e cada leitura soma um número fixo, que não cresce com a
// quantidade de pessoas ou de sessões. O número fica fixado aqui: se mudar, foi de propósito (a T016 mede o custo
// de cada uma). O "último uso" é gravado no máximo uma vez por minuto por sessão: a primeira leitura depois do login
// o grava (mais 1); as medidas abaixo vêm depois dela, no mesmo minuto.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { emitirToken } from "../../../src/modules/auth/tokens.js";
import { contarConsultas } from "../../apoio/contar-consultas.js";
import {
  BASE,
  NOVA_SENHA,
  ORIGEM,
  SENHA,
  montarAppDeAcesso,
  type AppDeAcesso,
  type SessaoDeTeste,
} from "../../apoio/app-de-acesso.js";
import { AGORA_DE_TESTE, criarUsuarioNoBanco } from "../../apoio/fabricas.js";

let api: AppDeAcesso;
let admin: SessaoDeTeste;
let consultas: ReturnType<typeof contarConsultas>;

beforeAll(async () => {
  api = await montarAppDeAcesso({ registrarConsultas: true });
  consultas = contarConsultas(api.banco);
  admin = await api.entrarComo("admin");
  for (let vez = 0; vez < 30; vez++) await criarUsuarioNoBanco(api.banco.administracao);
  for (let vez = 0; vez < 3; vez++) await api.entrar(admin.email);
  await api.app.inject({ method: "GET", url: `${BASE}/minha-conta`, headers: admin.cabecalhos });
  await api.app.filasDeTarefas.esvaziar(5000);
});
afterAll(() => api.fechar());

async function consultasDe(url: string): Promise<number> {
  consultas.zerar();
  const resposta = await api.app.inject({ method: "GET", url: `${BASE}${url}`, headers: admin.cabecalhos });
  await api.app.filasDeTarefas.esvaziar(5000);
  expect(resposta.statusCode).toBe(200);
  return consultas.total();
}

describe("consultas por leitura (autenticação + o número fixo da rota)", () => {
  it("GET /usuarios: a autenticação e 1 consulta (lista, total e situação juntos), com 30 pessoas", async () => {
    expect(await consultasDe("/usuarios")).toBe(1 + 1);
  });

  it("GET /minha-conta: a autenticação e 1 consulta (a pessoa e a troca de e-mail pendente juntas)", async () => {
    expect(await consultasDe("/minha-conta")).toBe(1 + 1);
  });

  it("GET /minha-conta não lê o hash da senha (só mostra a pessoa)", async () => {
    await consultasDe("/minha-conta");

    expect(consultas.textos().filter((sql) => sql.includes("senha_hash"))).toEqual([]);
  });

  it("GET /minha-conta/sessoes: a autenticação e 1 consulta, com 4 sessões abertas", async () => {
    expect(await consultasDe("/minha-conta/sessoes")).toBe(1 + 1);
  });
});

describe("o que cada escrita devolve do banco", () => {
  const escrever = (url: string, method: "PUT" | "POST" | "DELETE", payload: Record<string, unknown>) =>
    api.app.inject({ method, url: `${BASE}${url}`, headers: admin.cabecalhos, payload });

  it("alterar a pessoa (nome, papel, situação, bloqueio, e-mail, senha, exclusão) nunca traz o hash da senha", async () => {
    const pessoa = await criarUsuarioNoBanco(api.banco.administracao);
    const troca = { usuarioId: pessoa.id, tipo: "trocar_email", emailNovo: "novo@exemplo.com" } as const;
    const { token } = await api.banco.administracao.$transaction((tx) =>
      emitirToken(tx, { ...troca, validadeMs: 60_000, agora: AGORA_DE_TESTE }),
    );
    consultas.zerar();

    const respostas = [
      await escrever("/minha-conta", "PUT", { nome: "Outro Nome" }),
      await escrever(`/usuarios/${pessoa.id}`, "PUT", { nome: "Outro Nome", papel: "admin" }),
      await escrever(`/usuarios/${pessoa.id}/desbloquear`, "POST", { enviarLinkDeSenha: false }),
      await escrever("/confirmar-troca-email", "POST", { token }),
      await escrever(`/usuarios/${pessoa.id}/desativar`, "POST", {}),
      await escrever(`/usuarios/${pessoa.id}/reativar`, "POST", {}),
      await escrever(`/usuarios/${pessoa.id}`, "DELETE", { confirmacao: "EXCLUIR" }),
      await escrever("/minha-conta/senha", "PUT", { senhaAtual: SENHA, senhaNova: NOVA_SENHA }),
    ];

    expect(respostas.map((resposta) => resposta.statusCode)).toEqual([200, 200, 200, 204, 200, 200, 204, 204]);
    expect(consultas.textos().filter((sql) => /RETURNING.*senha_hash/s.test(sql))).toEqual([]);
  });

  it("criar um link de troca de e-mail não traz de volta o hash do link nem o e-mail novo", async () => {
    const pessoa = await criarUsuarioNoBanco(api.banco.administracao);
    consultas.zerar();

    await api.banco.administracao.$transaction((tx) =>
      emitirToken(tx, {
        usuarioId: pessoa.id,
        tipo: "trocar_email",
        emailNovo: "outro@exemplo.com",
        validadeMs: 60_000,
        agora: AGORA_DE_TESTE,
      }),
    );

    const insercoes = consultas.textos().filter((sql) => sql.includes('INSERT INTO "public"."token"'));
    expect(insercoes).toHaveLength(1);
    expect(insercoes.filter((sql) => /RETURNING.*("hash"|"email_novo")/s.test(sql))).toEqual([]);
  });
});

describe("o caminho até o hash de quem usa um link", () => {
  it("aceitar o convite com senha fraca: 1 consulta (o link e a pessoa juntos) antes de recusar, sem hash", async () => {
    const convidada = await criarUsuarioNoBanco(api.banco.administracao, { situacao: "convidado" });
    const { token } = await api.banco.administracao.$transaction((tx) =>
      emitirToken(tx, { usuarioId: convidada.id, tipo: "convite", validadeMs: 60_000, agora: AGORA_DE_TESTE }),
    );
    consultas.zerar();

    const resposta = await api.app.inject({
      method: "POST",
      url: `${BASE}/aceitar-convite`,
      headers: { origin: ORIGEM },
      payload: { token, senha: "fraca" },
    });

    expect(resposta.statusCode).toBe(400);
    expect(consultas.total()).toBe(1);
  });
});

describe("desconectar aparelhos: um DELETE só, sem transação em volta", () => {
  const semOUltimoUso = (textos: string[]) => textos.filter((sql) => !sql.includes('"ultimo_uso"'));

  it("DELETE /minha-conta/sessoes/:id: a autenticação e 1 consulta", async () => {
    const pessoa = await api.entrarComo("editor");
    await api.entrar(pessoa.email);
    // A primeira leitura grava o "último uso" desta sessão (uma vez por minuto, sem a requisição esperar: a gravação
    // pode terminar depois do zerar, e por isso fica fora da conta).
    const sessoes = (
      await api.app.inject({ method: "GET", url: `${BASE}/minha-conta/sessoes`, headers: pessoa.cabecalhos })
    ).json<{ id: string; atual: boolean }[]>();
    const alvo = sessoes.find((sessao) => !sessao.atual)?.id ?? "";
    consultas.zerar();

    const resposta = await api.app.inject({
      method: "DELETE",
      url: `${BASE}/minha-conta/sessoes/${alvo}`,
      headers: pessoa.cabecalhos,
    });

    expect(resposta.statusCode).toBe(204);
    expect(semOUltimoUso(consultas.textos())).toHaveLength(1 + 1);
  });

  it("DELETE /minha-conta/sessoes (sair de todos os outros): a autenticação e 1 consulta", async () => {
    const pessoa = await api.entrarComo("editor");
    await api.entrar(pessoa.email);
    // A primeira leitura grava o "último uso" desta sessão (uma vez por minuto, sem a requisição esperar: a gravação
    // pode terminar depois do zerar, e por isso fica fora da conta).
    await api.app.inject({ method: "GET", url: `${BASE}/minha-conta/sessoes`, headers: pessoa.cabecalhos });
    consultas.zerar();

    const resposta = await api.app.inject({
      method: "DELETE",
      url: `${BASE}/minha-conta/sessoes`,
      headers: pessoa.cabecalhos,
    });

    expect(resposta.statusCode).toBe(204);
    expect(semOUltimoUso(consultas.textos())).toHaveLength(1 + 1);
  });
});

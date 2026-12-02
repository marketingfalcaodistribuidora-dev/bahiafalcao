// Quantas consultas cada leitura faz, pelo HTTP e com o PostgreSQL real (spec 002, T014; plano §1 e §6): a
// autenticação é 1 consulta (sessão + pessoa num JOIN) e cada leitura soma um número fixo, que não cresce com a
// quantidade de pessoas ou de sessões. O número fica fixado aqui: se mudar, foi de propósito (a T016 mede o custo
// de cada uma). O "último uso" é gravado no máximo uma vez por minuto por sessão: a primeira leitura depois do login
// o grava (mais 1); as medidas abaixo vêm depois dela, no mesmo minuto.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { contarConsultas } from "../../apoio/contar-consultas.js";
import { BASE, montarAppDeAcesso, type AppDeAcesso, type SessaoDeTeste } from "../../apoio/app-de-acesso.js";
import { criarUsuarioNoBanco } from "../../apoio/fabricas.js";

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

  it("GET /minha-conta: a autenticação e 2 consultas (a pessoa e a troca de e-mail pendente)", async () => {
    expect(await consultasDe("/minha-conta")).toBe(1 + 2);
  });

  it("GET /minha-conta/sessoes: a autenticação e 1 consulta, com 4 sessões abertas", async () => {
    expect(await consultasDe("/minha-conta/sessoes")).toBe(1 + 1);
  });
});

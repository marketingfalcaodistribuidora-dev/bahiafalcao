// Planos das consultas de acesso (spec 002, T016; review-gate A, B e C): as funções REAIS dos repositórios rodam
// contra o PostgreSQL de medição, e o auto_explain grava o EXPLAIN (ANALYZE, BUFFERS) de cada comando, com o SQL exato
// que a API manda. Cada uma roda 3 vezes, com dois volumes:
// - grande: 100 pessoas (e 5.000 para a autenticação), 50 mil sessões, 50 mil links (49 mil vencidos) e 505 mil
//   atividades (o volume que o revisor de performance usou no review-gate C);
// - depois da limpeza: o mesmo, só com o que a limpeza deixa (links da última hora e atividades de até 12 meses).
// Não depende das CPUs da API (não há API aqui).
import { createHash } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, it } from "vitest";
import { buscarValidaComPessoa } from "../../src/modules/auth/sessoes.repositorio.js";
import {
  consultarLink,
  consumirToken,
  contarPedidosNaUltimaHora,
  emitirToken,
  invalidarTokensDoUsuario,
} from "../../src/modules/auth/tokens.js";
import { buscarParaLogin, travarUsuario } from "../../src/modules/auth/usuarios.repositorio.js";
import { contarEnviosDe, listarPagina, travarEnviosDe } from "../../src/modules/usuarios/usuarios.repositorio.js";
import { criarBanco, type Banco } from "../../src/shared/banco.js";
import { subirPostgresDeMedicao, type PostgresDeMedicao } from "./apoio/postgres-de-medicao.js";
import { ambiente, gravar } from "./apoio/registro.js";
import { analisar, semearAtividades, semearLinks, semearPessoas, semearSessoes, type Pessoa } from "./apoio/semear.js";

const VEZES = 3;
const HORA_MS = 3_600_000;

let postgres: PostgresDeMedicao;
let cliente: pg.Client;
let banco: Banco;
let pessoas: Pessoa[];
let sessoes: string[];
let links: { token: string; usuarioId: string; tipo: string }[];
const planos: { nome: string; volume: string; vez: number; planos: string[] }[] = [];
const volumes: Record<string, Record<string, number>> = {};

async function contarLinhas(): Promise<Record<string, number>> {
  const { rows } = await cliente.query<{ tabela: string; n: string }>(
    `SELECT 'usuario' AS tabela, count(*) AS n FROM usuario UNION ALL SELECT 'sessao', count(*) FROM sessao
     UNION ALL SELECT 'token', count(*) FROM token UNION ALL SELECT 'atividade', count(*) FROM atividade`,
  );
  return Object.fromEntries(rows.map((linha) => [linha.tabela, Number(linha.n)]));
}

/** Roda `acao` 3 vezes e guarda os planos de cada vez. */
async function explicar(nome: string, volume: string, acao: (vez: number) => Promise<unknown>): Promise<void> {
  for (let vez = 1; vez <= VEZES; vez++) {
    postgres.esquecerPlanos();
    await acao(vez);
    // O log do container chega por um fluxo: espera os planos aparecerem.
    for (let espera = 0; espera < 20 && postgres.planos("").length === 0; espera++) {
      await new Promise((pronto) => setTimeout(pronto, 100));
    }
    await new Promise((pronto) => setTimeout(pronto, 200));
    planos.push({ nome, volume, vez, planos: postgres.planos("") });
  }
}

/** Dos 50 mil links, os primeiros 49 mil venceram há 3 dias (a limpeza os apaga); os 1.000 últimos são da última hora. */
const LINKS_VENCIDOS = 49_000;
/**
 * Links de redefinição ainda válidos, de pessoas diferentes: o tipo é o índice módulo 3 (1 = redefinir) e só um em
 * cada cinco não foi invalidado (ordem n = índice + 1 múltipla de 5), então o índice é 4 módulo 15.
 */
const validos = () => links.filter((_, i) => i % 15 === 4 && i >= LINKS_VENCIDOS);

async function rodarTudo(volume: string): Promise<void> {
  const agora = new Date();
  const alguem = pessoas[7]?.id ?? "";
  const linksValidos = validos();
  const hashDaSessao = createHash("sha256")
    .update(sessoes[0] ?? "")
    .digest("hex");

  await explicar("autenticacao (buscarValidaComPessoa)", volume, () =>
    buscarValidaComPessoa(banco.administracao, { tokenHash: hashDaSessao, agora: new Date() }),
  );
  await explicar("consultarLink", volume, (vez) =>
    consultarLink(banco.administracao, {
      token: linksValidos[vez]?.token ?? "",
      tipo: "redefinir_senha",
      agora: new Date(),
    }),
  );
  await explicar("consumirToken", volume, (vez) =>
    banco.administracao.$transaction((tx) =>
      consumirToken(tx, { token: linksValidos[10 + vez]?.token ?? "", tipo: "redefinir_senha", agora: new Date() }),
    ),
  );
  await explicar("contarPedidosNaUltimaHora", volume, () =>
    contarPedidosNaUltimaHora(banco.administracao, { usuarioId: alguem, tipo: "redefinir_senha", agora }),
  );
  await explicar("listarPagina sem filtro", volume, () =>
    listarPagina(banco.administracao, { agora: new Date(), limite: 25, deslocamento: 0, situacao: undefined }),
  );
  await explicar("listarPagina com filtro convite_pendente", volume, () =>
    listarPagina(banco.administracao, { agora: new Date(), limite: 25, deslocamento: 0, situacao: "convite_pendente" }),
  );
  await explicar("listarPagina com filtro ativo, página 3", volume, () =>
    listarPagina(banco.administracao, { agora: new Date(), limite: 25, deslocamento: 50, situacao: "ativo" }),
  );
  await explicar("contarEnviosDe (sob a trava de envios)", volume, () =>
    banco.administracao.$transaction(async (tx) => {
      await travarEnviosDe(tx, alguem);
      return contarEnviosDe(tx, { usuarioId: alguem, desde: new Date(Date.now() - HORA_MS) });
    }),
  );
  await explicar("trabalho do esqueci (ler, travar, contar, invalidar e emitir)", volume, async (vez) => {
    const email = pessoas[20 + vez]?.email ?? "";
    const pessoa = await buscarParaLogin(banco.administracao, email);
    await banco.administracao.$transaction(async (tx) => {
      await travarUsuario(tx, pessoa?.id ?? "");
      await contarPedidosNaUltimaHora(tx, { usuarioId: pessoa?.id ?? "", tipo: "redefinir_senha", agora: new Date() });
      await emitirToken(tx, {
        usuarioId: pessoa?.id ?? "",
        tipo: "redefinir_senha",
        validadeMs: HORA_MS,
        agora: new Date(),
      });
    });
  });
  await explicar("invalidarTokensDoUsuario (desativar, trocar senha)", volume, (vez) =>
    banco.administracao.$transaction((tx) =>
      invalidarTokensDoUsuario(tx, { usuarioId: pessoas[40 + vez]?.id ?? "", agora: new Date() }),
    ),
  );
}

beforeAll(async () => {
  postgres = await subirPostgresDeMedicao();
  cliente = new pg.Client({ connectionString: postgres.url });
  await cliente.connect();
  pessoas = await semearPessoas(cliente, { quantidade: 100, administradores: 5, senhaHash: "x" });
  // 10 convidados com convite ainda válido (a lista com filtro procura por eles).
  await cliente.query(
    `WITH novos AS (
       INSERT INTO usuario (nome, email, papel, situacao, criado_em)
       SELECT 'Convidado ' || n, 'convidado' || n || '@exemplo.com', 'editor', 'convidado', now()
       FROM generate_series(1, 10) AS n RETURNING id)
     INSERT INTO token (usuario_id, tipo, hash, criado_em, expira_em)
     SELECT id, 'convite', md5(id::text) || md5(id::text || 'x'), now(), now() + interval '7 days' FROM novos`,
  );
  sessoes = await semearSessoes(cliente, { quantidade: 50_000, pessoas, conhecidas: 1 });
  links = await semearLinks(cliente, { quantidade: 50_000, pessoas, vencidos: LINKS_VENCIDOS });
  await semearAtividades(cliente, { quantidade: 505_000, antigas: 5_000, pessoas });
  await analisar(cliente);
  await postgres.ligarAutoExplain("falcao_perf", 1);
  banco = criarBanco({ url: postgres.url });
}, 600_000);

afterAll(async () => {
  gravar("explain", { ambiente: ambiente(postgres.versao), volumes, planos });
  await banco.fechar();
  await cliente.end();
  await postgres.parar();
});

describe("planos das consultas de acesso", () => {
  it("volume grande", async () => {
    volumes["grande"] = await contarLinhas();
    await rodarTudo("grande");
  }, 600_000);

  it("autenticação com 5.000 pessoas (o planejador troca de estratégia?)", async () => {
    const muitas = await semearPessoas(cliente, {
      quantidade: 4_900,
      administradores: 0,
      senhaHash: "x",
      prefixo: "outra",
    });
    const tokens = await semearSessoes(cliente, { quantidade: 1_000, pessoas: muitas, conhecidas: 1 });
    await analisar(cliente);
    volumes["5000 pessoas"] = await contarLinhas();
    const hash = createHash("sha256")
      .update(tokens[0] ?? "")
      .digest("hex");
    await explicar("autenticacao (buscarValidaComPessoa)", "5000 pessoas", () =>
      buscarValidaComPessoa(banco.administracao, { tokenHash: hash, agora: new Date() }),
    );
    await cliente.query("DELETE FROM sessao WHERE usuario_id IN (SELECT id FROM usuario WHERE email LIKE 'outra%')");
    await cliente.query("DELETE FROM usuario WHERE email LIKE 'outra%'");
  }, 600_000);

  it("depois da limpeza (só links da última hora e atividades de até 12 meses)", async () => {
    await cliente.query("DELETE FROM token WHERE criado_em < now() - interval '1 hour' OR expira_em <= now()");
    await cliente.query("DELETE FROM atividade WHERE criado_em < now() - interval '12 months'");
    await cliente.query("DELETE FROM sessao WHERE expira_em <= now()");
    await analisar(cliente);
    volumes["depois da limpeza"] = await contarLinhas();
    await rodarTudo("depois da limpeza");
  }, 600_000);
});

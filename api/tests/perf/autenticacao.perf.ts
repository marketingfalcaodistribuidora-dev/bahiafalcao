// Autenticação e lista de usuários sob carga (spec 002, §5 e T016): 20 conexões simultâneas, 50 mil sessões no
// banco (com ANALYZE), a API compilada noutro processo com 1, 2 ou todas as CPUs (PERF_CPUS).
// - autenticar custa 1 consulta e adiciona p95 < 15 ms: /perf/autenticada (só a autenticação) contra /perf/publica
//   (a mesma resposta, sem autenticação), cada conexão com a sua sessão;
// - listar usuários (100 pessoas no banco, páginas de 25): p95 < 100 ms;
// - o EXPLAIN (ANALYZE, BUFFERS) da consulta de autenticação DURANTE a carga, com o SQL exato que a API mandou: o
//   auto_explain grava no log do PostgreSQL o plano de 1 em cada 1.000 consultas;
// - HOT de `sessao`: 5.000 sessões diferentes renovadas uma vez cada.
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { gerarHash } from "../../src/modules/auth/senha.js";
import { ambienteDaMedicao, fixarCpusDoMedidor, subirApi, type ApiEmProcesso } from "./apoio/api-em-processo.js";
import { criarAgente, medirPorTempo, rajada, type Pedido } from "./apoio/medidor.js";
import { subirPostgresDeMedicao, type PostgresDeMedicao } from "./apoio/postgres-de-medicao.js";
import { AQUECIMENTO_MS, DURACAO_MS, RODADAS, ambiente, compilarApi, gravar } from "./apoio/registro.js";
import {
  SENHA_DA_MEDICAO,
  analisar,
  lerEstatisticas,
  lerHot,
  semearPessoas,
  semearSessoes,
  zerarEstatisticas,
} from "./apoio/semear.js";

const CONEXOES = 20;
const SESSOES = 50_000;
const SESSOES_DO_HOT = 5_000;

let postgres: PostgresDeMedicao;
let cliente: pg.Client;
let api: ApiEmProcesso;
let apiNoAr = false;
let tokens: string[];
const rodadas: Record<string, unknown>[] = [];
let hot: Record<string, unknown> = {};

const cookie = (token: string) => ({ cookie: `__Host-sessao=${token}` });

beforeAll(async () => {
  fixarCpusDoMedidor();
  compilarApi();
  postgres = await subirPostgresDeMedicao();
  cliente = new pg.Client({ connectionString: postgres.url });
  await cliente.connect();
  const pessoas = await semearPessoas(cliente, {
    quantidade: 100,
    administradores: CONEXOES,
    senhaHash: await gerarHash(SENHA_DA_MEDICAO),
  });
  // As primeiras sessões são de pessoas diferentes, na ordem: as 20 primeiras, de Administradores.
  tokens = await semearSessoes(cliente, { quantidade: SESSOES, pessoas, conhecidas: CONEXOES + SESSOES_DO_HOT });
  await analisar(cliente);
  // 1 em cada 1.000 consultas tem o plano gravado (o custo fica fora do que se mede, na prática).
  if (process.env["PERF_SEM_EXPLAIN"] !== "1") await postgres.ligarAutoExplain("falcao_perf", 0.001);
  api = await subirApi(ambienteDaMedicao(postgres.url, { LOG_NIVEL: process.env["PERF_LOG"] ?? "error" }));
  apiNoAr = true;
}, 300_000);

afterAll(async () => {
  if (apiNoAr) {
    gravar("autenticacao", {
      ambiente: ambiente(postgres.versao),
      postgres: postgres.configuracoes,
      api: { paralelismoReal: api.paralelismoReal, paralelismoUsado: api.paralelismoUsado, threads: api.threads },
      rodadas,
      hot,
    });
    await api.parar();
  }
  await cliente.end();
  await postgres.parar();
});

async function medir(pedido: (conexao: number, vez: number) => Pedido) {
  api.zerar();
  const resumo = await medirPorTempo({
    endereco: api.endereco,
    conexoes: CONEXOES,
    aquecimentoMs: AQUECIMENTO_MS,
    duracaoMs: DURACAO_MS,
    pedido,
  });
  return { ...resumo, servidor: await api.relatorio() };
}

/**
 * Os planos da consulta de autenticação gravados pelo auto_explain durante a carga (amostra), com o SQL exato que a
 * API mandou: quantos, o tempo de execução de cada um e dois deles por extenso (o típico e o mais lento).
 */
function planosDaAutenticacao() {
  const planos = postgres.planos("FROM sessao s");
  const tempo = (plano: string) => Number(/duration: ([\d.]+) ms/.exec(plano)?.[1] ?? "0");
  const ordenados = [...planos].sort((a, b) => tempo(a) - tempo(b));
  return {
    quantidade: planos.length,
    msDeCada: ordenados.map(tempo),
    tipico: ordenados[Math.floor(ordenados.length / 2)] ?? "nenhum plano na amostra",
    maisLento: ordenados.at(-1) ?? "nenhum plano na amostra",
  };
}

describe(`autenticação e lista com ${String(CONEXOES)} conexões`, () => {
  for (let rodada = 1; rodada <= RODADAS; rodada++) {
    it(`rodada ${String(rodada)}`, async () => {
      const publica = await medir(() => ({ metodo: "GET", caminho: "/perf/publica" }));

      await zerarEstatisticas(cliente);
      postgres.esquecerPlanos();
      const autenticada = await medir((conexao) => ({
        metodo: "GET",
        caminho: "/perf/autenticada",
        cabecalhos: cookie(tokens[conexao] ?? ""),
      }));
      const explicacao = planosDaAutenticacao();
      const consultas = await lerEstatisticas(cliente);

      const lista = await medir((conexao, vez) => ({
        metodo: "GET",
        caminho: `/api/admin/usuarios?pagina=${String((vez % 4) + 1)}`,
        cabecalhos: cookie(tokens[conexao] ?? ""),
      }));

      const autenticacoes = consultas.find((c) => c.consulta.includes("FROM sessao s"))?.chamadas ?? 0;
      const ultimoUso = consultas.find((c) => c.consulta.startsWith('UPDATE "public"."sessao"'))?.chamadas ?? 0;
      const totalDeComandos = consultas.reduce((soma, c) => soma + c.chamadas, 0);
      rodadas.push({
        rodada,
        publica,
        autenticada,
        lista,
        consultasNaAutenticada: { autenticacoes, ultimoUso, totalDeComandos, comandos: consultas },
        explainDaAutenticacao: explicacao,
      });

      expect.soft(autenticada.p95 - publica.p95, "autenticar adiciona p95 < 15 ms").toBeLessThan(15);
      expect.soft(lista.p95, "lista de usuários p95 < 100 ms").toBeLessThan(100);
    }, 300_000);
  }

  it(`HOT em sessao: ${String(SESSOES_DO_HOT)} sessões renovadas uma vez cada`, async () => {
    const antes = await lerHot(cliente, "sessao");
    const fila = tokens.slice(CONEXOES);
    const agente = criarAgente(CONEXOES);
    for (let inicio = 0; inicio < fila.length; inicio += CONEXOES) {
      const respostas = await rajada(
        api.endereco,
        fila.slice(inicio, inicio + CONEXOES).map((token) => ({
          metodo: "GET" as const,
          caminho: "/perf/autenticada",
          cabecalhos: cookie(token),
        })),
        agente,
      );
      expect(respostas.every((resposta) => resposta.status === 200)).toBe(true);
    }
    agente.destroy();
    // As estatísticas de tabela chegam ao pg_stat_user_tables com atraso (a conexão ociosa só as envia depois de ~10 s): espera a contagem parar de mudar.
    let depois = await lerHot(cliente, "sessao");
    for (let vez = 0; vez < 60; vez++) {
      await new Promise((pronto) => setTimeout(pronto, 500));
      const agora = await lerHot(cliente, "sessao");
      if (agora.atualizacoes === depois.atualizacoes && agora.atualizacoes - antes.atualizacoes >= SESSOES_DO_HOT)
        break;
      depois = agora;
    }
    hot = {
      sessao: {
        atualizacoes: depois.atualizacoes - antes.atualizacoes,
        hot: depois.hot - antes.hot,
      },
      usuario: await lerHot(cliente, "usuario"),
    };
    expect(depois.atualizacoes).toBeGreaterThan(antes.atualizacoes);
  }, 300_000);
});

// A limpeza periódica com volume (spec 002, T016; plano §3; review-gate A): 100 mil linhas vencidas em cada tabela,
// mais 100 mil que ficam (sem índice em `expira_em`, cada lote pode varrer a tabela). Roda a limpeza REAL (lotes de
// 5.000 numa CTE materializada com FOR UPDATE SKIP LOCKED, pausa de 100 ms) e o auto_explain grava o EXPLAIN
// (ANALYZE, BUFFERS) de cada DELETE, com o tempo de cada lote. 3 rodadas, cada uma com o banco semeado de novo.
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { criarLimpeza } from "../../src/modules/limpeza/limpeza.js";
import { criarBanco, type Banco } from "../../src/shared/banco.js";
import { subirPostgresDeMedicao, type PostgresDeMedicao } from "./apoio/postgres-de-medicao.js";
import { RODADAS, ambiente, gravar } from "./apoio/registro.js";
import {
  analisar,
  semearAtividades,
  semearLinks,
  semearPessoas,
  semearSessoes,
  semearTentativas,
  type Pessoa,
} from "./apoio/semear.js";

const VENCIDAS = 100_000;
const FICAM = 100_000;

let postgres: PostgresDeMedicao;
let cliente: pg.Client;
let banco: Banco;
let pessoas: Pessoa[];
const rodadas: Record<string, unknown>[] = [];

const TABELAS = {
  tentativas: "DELETE FROM tentativa_desconhecida",
  sessoes: "DELETE FROM sessao",
  tokens: "DELETE FROM token",
  atividades: "DELETE FROM atividade",
} as const;

beforeAll(async () => {
  postgres = await subirPostgresDeMedicao();
  cliente = new pg.Client({ connectionString: postgres.url });
  await cliente.connect();
  pessoas = await semearPessoas(cliente, { quantidade: 100, administradores: 5, senhaHash: "x" });
  await postgres.ligarAutoExplain("falcao_perf", 1);
  banco = criarBanco({ url: postgres.url });
}, 300_000);

afterAll(async () => {
  gravar("limpeza", { ambiente: ambiente(postgres.versao), vencidas: VENCIDAS, ficam: FICAM, rodadas });
  await banco.fechar();
  await cliente.end();
  await postgres.parar();
});

describe(`limpeza com ${String(VENCIDAS)} linhas vencidas e ${String(FICAM)} que ficam, por tabela`, () => {
  for (let rodada = 1; rodada <= RODADAS; rodada++) {
    it(`rodada ${String(rodada)}`, async () => {
      await cliente.query("TRUNCATE tentativa_desconhecida, sessao, token, atividade");
      await semearTentativas(cliente, { quantidade: VENCIDAS + FICAM, vencidos: VENCIDAS });
      await semearSessoes(cliente, { quantidade: VENCIDAS + FICAM, pessoas, conhecidas: 0, vencidas: VENCIDAS });
      await semearLinks(cliente, { quantidade: VENCIDAS + FICAM, pessoas, vencidos: VENCIDAS });
      await semearAtividades(cliente, { quantidade: VENCIDAS + FICAM, antigas: VENCIDAS, pessoas });
      await analisar(cliente);
      postgres.esquecerPlanos();

      const eventos: string[] = [];
      const limpeza = criarLimpeza({
        banco: banco.administracao,
        relogio: { agora: () => Date.now() },
        janelaDoBloqueioMin: 15,
        seguranca: { registrar: (evento) => eventos.push(evento) },
        pausar: (ms) => new Promise((pronto) => setTimeout(pronto, ms)),
      });
      const inicio = performance.now();
      const resultado = await limpeza.limpar();
      const totalMs = Math.round(performance.now() - inicio);
      await new Promise((pronto) => setTimeout(pronto, 1_000));

      const porTabela = Object.fromEntries(
        Object.entries(TABELAS).map(([tabela, trecho]) => {
          const planos = postgres.planos(trecho);
          const tempos = planos.map((plano) => Number(/duration: ([\d.]+) ms/.exec(plano)?.[1] ?? "0"));
          return [
            tabela,
            {
              lotes: planos.length,
              msPorLote: tempos,
              maiorMs: Math.max(...tempos),
              primeiroPlano: planos[0] ?? "",
              ultimoPlano: planos.at(-1) ?? "",
            },
          ];
        }),
      );
      rodadas.push({ rodada, resultado, totalMs, eventos, porTabela });

      expect(resultado).toMatchObject({
        tentativas: VENCIDAS,
        sessoes: VENCIDAS,
        tokens: VENCIDAS,
        atividades: VENCIDAS,
        completa: true,
      });
      for (const { maiorMs } of Object.values(porTabela)) expect.soft(maiorMs, "cada lote < 1 s").toBeLessThan(1_000);
    }, 300_000);
  }
});

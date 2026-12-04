// Concorrência de hash (spec 002, T016; review-gate A e B), com 1, 2 ou todas as CPUs (PERF_CPUS):
// - o tempo de um `crypto.argon2` fora da API (1 e 2 ao mesmo tempo, mesmas CPUs) contra o de dentro dela;
// - 1 contra 2 hashes ao mesmo tempo na API (a concorrência sai de `availableParallelism`, aqui forçado por
//   PERF_PARALELISMO): vazão de logins, p95 com 5 logins simultâneos em laço fechado e o tempo de cada hash. O teto
//   por segundo sobe para 1.000 (o máximo aceito) para medir a vazão da CPU, e não a do teto.
import pg from "pg";
import { afterAll, beforeAll, describe, it } from "vitest";
import { gerarHash } from "../../src/modules/auth/senha.js";
import {
  ORIGEM,
  ambienteDaMedicao,
  fixarCpusDoMedidor,
  medirHashIsolado,
  subirApi,
  type HashIsolado,
} from "./apoio/api-em-processo.js";
import { medirPorTempo } from "./apoio/medidor.js";
import { subirPostgresDeMedicao, type PostgresDeMedicao } from "./apoio/postgres-de-medicao.js";
import { AQUECIMENTO_MS, DURACAO_MS, RODADAS, ambiente, compilarApi, gravar } from "./apoio/registro.js";
import { SENHA_DA_MEDICAO, analisar, semearPessoas, type Pessoa } from "./apoio/semear.js";

let postgres: PostgresDeMedicao;
let cliente: pg.Client;
let pessoas: Pessoa[];
let isolado: HashIsolado | undefined;
const variantes: Record<string, unknown>[] = [];

const resumoDoIsolado = (porHash: number[]) => {
  const ordenados = [...porHash].sort((a, b) => a - b);
  const em = (p: number) =>
    Math.round((ordenados[Math.min(ordenados.length - 1, Math.floor(p * ordenados.length))] ?? 0) * 10) / 10;
  return { quantidade: ordenados.length, p50: em(0.5), p95: em(0.95) };
};

beforeAll(async () => {
  fixarCpusDoMedidor();
  compilarApi();
  postgres = await subirPostgresDeMedicao();
  cliente = new pg.Client({ connectionString: postgres.url });
  await cliente.connect();
  pessoas = await semearPessoas(cliente, {
    quantidade: 100,
    administradores: 5,
    senhaHash: await gerarHash(SENHA_DA_MEDICAO),
  });
  await analisar(cliente);
}, 300_000);

afterAll(async () => {
  gravar("hash", {
    ambiente: ambiente(postgres.versao),
    isolado: isolado && {
      paralelismoReal: isolado.paralelismoReal,
      um: { ...resumoDoIsolado(isolado.resultado["1"]?.porHash ?? []), vazao: isolado.resultado["1"]?.vazao },
      dois: { ...resumoDoIsolado(isolado.resultado["2"]?.porHash ?? []), vazao: isolado.resultado["2"]?.vazao },
    },
    variantes,
  });
  await cliente.end();
  await postgres.parar();
});

describe("hash de senha", () => {
  it("fora da API: 1 e 2 hashes ao mesmo tempo, nas mesmas CPUs", async () => {
    isolado = await medirHashIsolado();
  }, 300_000);

  // PERF_PARALELISMO=2 dá concorrência 1; =3 dá concorrência 2 (concorrenciaDeHash = max(1, min(2, CPUs − 1))).
  for (const [concorrencia, paralelismo] of [
    [1, "2"],
    [2, "3"],
  ] as const) {
    it(`na API, ${String(concorrencia)} hash(es) por vez, 5 logins simultâneos em laço fechado`, async () => {
      const api = await subirApi(
        ambienteDaMedicao(postgres.url, { PERF_PARALELISMO: paralelismo, LIMITE_HASHES_POR_SEGUNDO: "1000" }),
      );
      try {
        for (let rodada = 1; rodada <= RODADAS; rodada++) {
          api.zerar();
          let vez = 0;
          const resumo = await medirPorTempo({
            endereco: api.endereco,
            conexoes: 5,
            aquecimentoMs: AQUECIMENTO_MS,
            duracaoMs: DURACAO_MS,
            // Um 503 (fila cheia ou espera acima de 2 s) é resultado, não falha da medição: fica contado em porStatus.
            exigir2xx: false,
            pedido: () => ({
              metodo: "POST",
              caminho: "/api/admin/login",
              cabecalhos: { origin: ORIGEM },
              corpo: { email: pessoas[vez++ % pessoas.length]?.email ?? "", senha: SENHA_DA_MEDICAO },
            }),
          });
          variantes.push({ concorrencia, rodada, login: resumo, servidor: await api.relatorio() });
        }
      } finally {
        await api.parar();
      }
    }, 600_000);
  }
});

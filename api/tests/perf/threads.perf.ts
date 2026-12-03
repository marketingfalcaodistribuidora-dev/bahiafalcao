// Pool de threads do Node (spec 002, T016; review-gate A e B): UV_THREADPOOL_SIZE 4 contra 8, com 1, 2 ou todas as
// CPUs (PERF_CPUS), enquanto 50 logins por segundo saturam o teto de 10 hashes por segundo. Mede uma rota pública que
// também usa o pool de threads (gzip de 64 KB, como uma resposta comprimida) e o tempo do 503 do login.
import pg from "pg";
import { afterAll, beforeAll, describe, it } from "vitest";
import { gerarHash } from "../../src/modules/auth/senha.js";
import { ORIGEM, ambienteDaMedicao, fixarCpusDoMedidor, subirApi } from "./apoio/api-em-processo.js";
import { fluxo, medirPorTempo, resumirRespostas } from "./apoio/medidor.js";
import { subirPostgresDeMedicao, type PostgresDeMedicao } from "./apoio/postgres-de-medicao.js";
import { AQUECIMENTO_MS, DURACAO_MS, RODADAS, ambiente, compilarApi, gravar } from "./apoio/registro.js";
import { SENHA_DA_MEDICAO, analisar, semearPessoas } from "./apoio/semear.js";

let postgres: PostgresDeMedicao;
let cliente: pg.Client;
const variantes: Record<string, unknown>[] = [];

beforeAll(async () => {
  fixarCpusDoMedidor();
  compilarApi();
  postgres = await subirPostgresDeMedicao();
  cliente = new pg.Client({ connectionString: postgres.url });
  await cliente.connect();
  await semearPessoas(cliente, { quantidade: 10, administradores: 1, senhaHash: await gerarHash(SENHA_DA_MEDICAO) });
  await analisar(cliente);
}, 300_000);

afterAll(async () => {
  gravar("threads", { ambiente: ambiente(postgres.versao), variantes });
  await cliente.end();
  await postgres.parar();
});

describe("UV_THREADPOOL_SIZE sob carga de login", () => {
  for (const threads of ["4", "8"]) {
    it(`${threads} threads`, async () => {
      const api = await subirApi(ambienteDaMedicao(postgres.url, { UV_THREADPOOL_SIZE: threads }));
      try {
        for (let rodada = 1; rodada <= RODADAS; rodada++) {
          await new Promise((pronto) => setTimeout(pronto, 2_000));
          api.zerar();
          const [respostas, comprimida] = await Promise.all([
            fluxo({
              endereco: api.endereco,
              porSegundo: 50,
              intervaloMs: 100,
              duracaoMs: DURACAO_MS + AQUECIMENTO_MS,
              pedido: (vez) => ({
                metodo: "POST",
                caminho: "/api/admin/login",
                cabecalhos: { origin: ORIGEM },
                corpo: {
                  email: `fluxo-${threads}-${String(rodada)}-${String(vez)}@exemplo.com`,
                  senha: "Senha-Errada-1",
                },
              }),
            }),
            medirPorTempo({
              endereco: api.endereco,
              conexoes: 20,
              aquecimentoMs: AQUECIMENTO_MS,
              duracaoMs: DURACAO_MS,
              pedido: () => ({ metodo: "GET", caminho: "/perf/comprimida" }),
            }),
          ]);
          variantes.push({
            threads,
            rodada,
            comprimida,
            login: { porStatus: resumirRespostas(respostas).porStatus, tempoDo503: resumirRespostas(respostas, 503) },
            servidor: await api.relatorio(),
          });
        }
      } finally {
        await api.parar();
      }
    }, 600_000);
  }
});

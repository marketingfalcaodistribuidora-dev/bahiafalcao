// Processo da API durante a medição (spec 000, plano §7; spec 002, T016). Roda no Node puro (sem tsx), com a API
// COMPILADA (`dist/`), num processo separado do medidor. Espera a mensagem "comecar" antes de carregar a API, para o
// medidor ter tempo de fixar as CPUs do processo (afinidade). Mede de dentro:
// - o atraso do laço de eventos (`monitorEventLoopDelay`, resolução de 10 ms: o valor inclui esse intervalo);
// - o tempo de cada `crypto.argon2` dentro do servidor (a função é embrulhada antes de a API carregar);
// - o uso de CPU do processo.
// Rotas só da medição (nunca existem na API): /perf/publica (sem banco), /perf/publica-banco (uma consulta pelo pool
// público), /perf/comprimida (gzip de 64 KB, que usa o pool de threads, como o hash) e /perf/autenticada (só a
// autenticação, papel "logado").
// Com PERF_MODO=isolado, não sobe a API: só calcula hashes com os parâmetros da API, 1 e 2 por vez, e sai.
import crypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { createHistogram, monitorEventLoopDelay, performance } from "node:perf_hooks";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Banco } from "../../../src/shared/banco.js";
import type { iniciarServidor as IniciarServidor } from "../../../src/servidor.js";

type Mensagem = { tipo: "comecar" } | { tipo: "zerar" } | { tipo: "relatorio" };

const enviar = (mensagem: unknown) => {
  process.send?.(mensagem);
};
const ms = (nanos: number) => Math.round(nanos / 1e3) / 1e3;

// O tempo de cada hash dentro do processo: embrulha crypto.argon2 ANTES de a API importar a função.
const tempoDoHash = createHistogram();
const argon2Original = crypto.argon2;
const embrulhado: typeof crypto.argon2 = (algoritmo, parametros, pronto) => {
  const inicio = performance.now();
  argon2Original(algoritmo, parametros, (erro, resultado) => {
    tempoDoHash.record(Math.max(1, Math.round((performance.now() - inicio) * 1000)));
    pronto(erro, resultado);
  });
};
crypto.argon2 = embrulhado;
syncBuiltinESMExports();

/**
 * Lido DEPOIS de o medidor fixar as CPUs (o processo nasce com as do medidor). Com PERF_PARALELISMO, a API acha que
 * tem essa quantidade de CPUs (é o que decide a concorrência de hash).
 */
let paralelismoReal = 0;
function lerParalelismo(): void {
  paralelismoReal = os.availableParallelism();
  const paralelismo = Number(process.env["PERF_PARALELISMO"] ?? "0");
  if (paralelismo > 0) os.availableParallelism = () => paralelismo;
  syncBuiltinESMExports();
}

const calcularHash = promisify(crypto.argon2);
async function umHash(): Promise<number> {
  const inicio = performance.now();
  await calcularHash("argon2id", {
    message: crypto.randomBytes(16),
    nonce: crypto.randomBytes(16),
    parallelism: 1,
    tagLength: 32,
    memory: 65_536,
    passes: 3,
  });
  return performance.now() - inicio;
}

async function modoIsolado(): Promise<void> {
  const resultado: Record<string, { porHash: number[]; vazao: number }> = {};
  for (const simultaneos of [1, 2]) {
    await Promise.all(Array.from({ length: simultaneos }, () => umHash())); // aquecimento
    const porHash: number[] = [];
    const inicio = performance.now();
    for (let leva = 0; leva < 20; leva++) {
      porHash.push(...(await Promise.all(Array.from({ length: simultaneos }, () => umHash()))));
    }
    const total = performance.now() - inicio;
    resultado[String(simultaneos)] = { porHash, vazao: (porHash.length / total) * 1000 };
  }
  enviar({ tipo: "isolado", resultado, paralelismoReal, cpus: os.cpus().length });
}

async function subirApi(): Promise<void> {
  const caminho = new URL("../../../dist/servidor.js", import.meta.url).href;
  const { iniciarServidor } = (await import(caminho)) as { iniciarServidor: typeof IniciarServidor };
  const corpoGrande = JSON.stringify(
    Array.from({ length: 800 }, (_, i) => ({
      codigo: `PECA-${String(i)}`,
      nome: `Peça de exemplo número ${String(i)}`,
    })),
  );
  const comprimir = promisify(gzip);
  const ok = z.object({ ok: z.boolean() });

  const servidor = await iniciarServidor(process.env, (app: FastifyInstance, banco: Banco) => {
    app.get("/perf/publica", { config: { acesso: "publico" }, schema: { response: { 200: ok } } }, () => ({
      ok: true,
    }));
    app.get("/perf/publica-banco", { config: { acesso: "publico" }, schema: { response: { 200: ok } } }, async () => {
      await banco.publico.$queryRaw`SELECT 1`;
      return { ok: true };
    });
    app.get("/perf/comprimida", { config: { acesso: "publico" }, schema: { response: { 200: ok } } }, async () => {
      await comprimir(corpoGrande);
      return { ok: true };
    });
    app.get("/perf/autenticada", { config: { acesso: "logado" }, schema: { response: { 200: ok } } }, () => ({
      ok: true,
    }));
  });

  const laco = monitorEventLoopDelay({ resolution: 10 });
  laco.enable();
  let cpuAntes = process.cpuUsage();
  let inicio = performance.now();

  process.on("message", (mensagem: Mensagem) => {
    if (mensagem.tipo === "zerar") {
      laco.reset();
      tempoDoHash.reset();
      cpuAntes = process.cpuUsage();
      inicio = performance.now();
    }
    if (mensagem.tipo === "relatorio") {
      const cpu = process.cpuUsage(cpuAntes);
      const decorrido = performance.now() - inicio;
      enviar({
        tipo: "relatorio",
        laco: { p50: ms(laco.percentile(50)), p99: ms(laco.percentile(99)), max: ms(laco.max) },
        hash: {
          quantidade: tempoDoHash.count,
          p50: tempoDoHash.count ? Math.round(tempoDoHash.percentile(50)) / 1000 : 0,
          p95: tempoDoHash.count ? Math.round(tempoDoHash.percentile(95)) / 1000 : 0,
        },
        // CPU usada pelo processo ÷ tempo decorrido (1,0 = uma CPU inteira).
        cpu: Math.round(((cpu.user + cpu.system) / 1000 / decorrido) * 100) / 100,
        memoriaMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
      });
    }
  });
  process.on("disconnect", () => {
    void servidor.encerrar().finally(() => process.exit(0));
  });
  enviar({
    tipo: "pronto",
    endereco: servidor.endereco,
    paralelismoReal,
    paralelismoUsado: os.availableParallelism(),
    cpus: os.cpus().length,
    threads: process.env["UV_THREADPOOL_SIZE"] ?? "4",
  });
}

process.once("message", (mensagem: Mensagem) => {
  if (mensagem.tipo !== "comecar") return;
  lerParalelismo();
  const tarefa = process.env["PERF_MODO"] === "isolado" ? modoIsolado() : subirApi();
  tarefa.catch((erro: unknown) => {
    enviar({ tipo: "erro", mensagem: erro instanceof Error ? erro.message : "falha ao subir" });
    process.exit(1);
  });
});
enviar({ tipo: "carregado" });

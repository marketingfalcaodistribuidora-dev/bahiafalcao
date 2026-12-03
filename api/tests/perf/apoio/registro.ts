// Registro bruto de uma medição (spec 000, CA8.1; spec 002, T016): o ambiente (data, commit, CPU, sistema, Node,
// PostgreSQL, CPUs da API) e os números de cada rodada, num JSON fora do repositório (PERF_SAIDA, ou a pasta
// temporária do sistema). O resumo que vai para docs/perf/ é escrito à mão a partir dele, sem caminho da máquina.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { CPUS } from "./api-em-processo.js";

export const RODADAS = Number(process.env["PERF_RODADAS"] ?? "3");
export const DURACAO_MS = Number(process.env["PERF_DURACAO_MS"] ?? "30000");
export const AQUECIMENTO_MS = Number(process.env["PERF_AQUECIMENTO_MS"] ?? "5000");

export function ambiente(versaoDoPostgres: string): Record<string, unknown> {
  return {
    data: new Date().toISOString(),
    commit: execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim(),
    cpu: os.cpus()[0]?.model ?? "?",
    cpusLogicas: os.cpus().length,
    memoriaGb: Math.round(os.totalmem() / 1024 ** 3),
    sistema: `${os.type()} ${os.release()}`,
    node: process.version,
    postgres: versaoDoPostgres,
    cpusDaApi: CPUS,
    rodadas: RODADAS,
    duracaoMs: DURACAO_MS,
    aquecimentoMs: AQUECIMENTO_MS,
  };
}

export function gravar(nome: string, dados: unknown): string {
  const pasta = process.env["PERF_SAIDA"] ?? path.join(os.tmpdir(), "falcao-perf");
  mkdirSync(pasta, { recursive: true });
  const arquivo = path.join(pasta, `${nome}-cpus-${CPUS}.json`);
  writeFileSync(arquivo, JSON.stringify(dados, null, 2));
  return arquivo;
}

/** Compila a API (a medição usa o `dist/`, o mesmo código que roda em produção). */
export function compilarApi(): void {
  const pastaDaApi = new URL("../../../", import.meta.url);
  const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
  execFileSync(process.execPath, [tsc, "-p", "tsconfig.build.json"], {
    cwd: pastaDaApi,
    stdio: "pipe",
  });
}

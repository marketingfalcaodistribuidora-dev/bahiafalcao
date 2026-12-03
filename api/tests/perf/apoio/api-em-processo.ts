// Sobe a API compilada num processo filho para a medição (spec 000, plano §7; spec 002, T016) e conversa com ele por
// IPC. As CPUs do processo são fixadas (afinidade do Windows, pelo PowerShell) ANTES de a API carregar:
// - PERF_CPUS=1: só a CPU lógica 2; PERF_CPUS=2: as CPUs lógicas 2 e 4 (dois núcleos físicos diferentes);
//   PERF_CPUS=todas (padrão): todas as CPUs lógicas;
// - o medidor (este processo) fica nas CPUs lógicas 8 a 15, para não disputar com a API quando ela está limitada.
// No Linux (VPS ou container) a afinidade seria `taskset`; aqui só o Windows foi medido.
import { execFileSync, fork, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpus } from "node:os";
import { fileURLToPath } from "node:url";

export type Cpus = "1" | "2" | "todas";

export const CPUS: Cpus = ((): Cpus => {
  const valor = process.env["PERF_CPUS"] ?? "todas";
  if (valor === "1" || valor === "2" || valor === "todas") return valor;
  throw new Error("PERF_CPUS deve ser 1, 2 ou todas");
})();

// O processo filho herda as CPUs do medidor: "todas" também precisa ser fixada (todas as CPUs lógicas).
const MASCARAS: Record<Cpus, number> = { "1": 0x4, "2": 0x14, todas: 2 ** cpus().length - 1 };
const MASCARA_DO_MEDIDOR = 0xff00;

/** Fixa as CPUs de um processo do Windows (máscara de afinidade). */
export function fixarCpus(pid: number, mascara: number): void {
  execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `(Get-Process -Id ${String(pid)}).ProcessorAffinity = [IntPtr]${String(mascara)}`,
    ],
    { stdio: "pipe" },
  );
}

export function fixarCpusDoMedidor(): void {
  fixarCpus(process.pid, MASCARA_DO_MEDIDOR);
}

export interface Relatorio {
  laco: { p50: number; p99: number; max: number };
  hash: { quantidade: number; p50: number; p95: number };
  cpu: number;
  memoriaMb: number;
}

export interface ApiEmProcesso {
  endereco: URL;
  paralelismoReal: number;
  paralelismoUsado: number;
  cpusDoSistema: number;
  threads: string;
  zerar(): void;
  relatorio(): Promise<Relatorio>;
  parar(): Promise<void>;
}

export const ORIGEM = "http://localhost:3000";

/** O ambiente da API na medição: desenvolvimento, log só de aviso, limite geral desligado para 127.0.0.1. */
export function ambienteDaMedicao(urlDoBanco: string, extras: Record<string, string> = {}): Record<string, string> {
  return {
    NODE_ENV: "development",
    DATABASE_URL: urlDoBanco,
    LOG_NIVEL: "error",
    PORTA: "0",
    LIMITE_IGNORAR_IPS: "127.0.0.1",
    LIMITE_GERAL_POR_MIN: "10000",
    SEGREDO_DA_APLICACAO: randomBytes(32).toString("base64"),
    ORIGENS_DA_ADMIN: ORIGEM,
    CORS_ORIGENS: ORIGEM,
    URL_DA_ADMIN: `${ORIGEM}/admin`,
    EMAIL_PROVEDOR: "mailpit",
    MAILPIT_URL: "http://127.0.0.1:9",
    UV_THREADPOOL_SIZE: "8",
    LIMITE_ACESSO_POR_IP: "1000",
    ...extras,
  };
}

function esperarMensagem<T>(filho: ChildProcess, tipo: string, prazoMs = 60_000): Promise<T> {
  return new Promise((pronto, falhou) => {
    const temporizador = setTimeout(() => {
      falhou(new Error(`o processo da API não respondeu "${tipo}" em ${String(prazoMs)} ms`));
    }, prazoMs);
    const ouvir = (mensagem: { tipo: string; mensagem?: string }) => {
      if (mensagem.tipo === "erro") {
        clearTimeout(temporizador);
        falhou(new Error(mensagem.mensagem));
      }
      if (mensagem.tipo !== tipo) return;
      clearTimeout(temporizador);
      filho.off("message", ouvir);
      pronto(mensagem as T);
    };
    filho.on("message", ouvir);
  });
}

function iniciarFilho(env: Record<string, string>): ChildProcess {
  const arquivo = fileURLToPath(new URL("./processo-da-api.ts", import.meta.url));
  // Só o ambiente da medição (e o PATH/SystemRoot que o Windows exige): nada do .env do desenvolvimento.
  return fork(arquivo, [], {
    env: { PATH: process.env["PATH"] ?? "", SystemRoot: process.env["SystemRoot"] ?? "", ...env },
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
}

async function prepararFilho(filho: ChildProcess): Promise<void> {
  await esperarMensagem(filho, "carregado");
  const mascara = MASCARAS[CPUS];
  if (filho.pid !== undefined) fixarCpus(filho.pid, mascara);
  filho.send({ tipo: "comecar" });
}

export async function subirApi(env: Record<string, string>): Promise<ApiEmProcesso> {
  const filho = iniciarFilho(env);
  await prepararFilho(filho);
  const pronto = await esperarMensagem<{
    endereco: string;
    paralelismoReal: number;
    paralelismoUsado: number;
    cpus: number;
    threads: string;
  }>(filho, "pronto");
  return {
    endereco: new URL(pronto.endereco),
    paralelismoReal: pronto.paralelismoReal,
    paralelismoUsado: pronto.paralelismoUsado,
    cpusDoSistema: pronto.cpus,
    threads: pronto.threads,
    zerar: () => filho.send({ tipo: "zerar" }),
    relatorio: async () => {
      const resposta = esperarMensagem<Relatorio>(filho, "relatorio");
      filho.send({ tipo: "relatorio" });
      return resposta;
    },
    parar: () =>
      new Promise((pronto) => {
        filho.once("exit", () => {
          pronto();
        });
        filho.disconnect();
      }),
  };
}

export interface HashIsolado {
  resultado: Record<string, { porHash: number[]; vazao: number }>;
  paralelismoReal: number;
  cpus: number;
}

/** Hashes fora da API, com as mesmas CPUs (o "isolado" do review-gate B). */
export async function medirHashIsolado(): Promise<HashIsolado> {
  const filho = iniciarFilho({ PERF_MODO: "isolado", UV_THREADPOOL_SIZE: "8" });
  await prepararFilho(filho);
  const resultado = await esperarMensagem<HashIsolado>(filho, "isolado", 120_000);
  filho.disconnect();
  return resultado;
}

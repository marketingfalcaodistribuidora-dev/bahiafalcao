// Banco descartável da medição de performance (spec 002, T016). Um container próprio, com a MESMA imagem, o
// mesmo initdb e as mesmas configurações do api/docker-compose.yml (lidos do arquivo, como nos testes), mas SEM
// desligar a gravação em disco (fsync e afins ficam como em produção) e com o pg_stat_statements no schema
// `medicao`, como no script de inicialização do compose. Nunca toca no banco de desenvolvimento: sobe, mede e some.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import pg from "pg";
import { lerPostgresDoCompose } from "../../apoio/postgres-do-compose.js";

export interface PostgresDeMedicao {
  /** URL do banco já migrado (`falcao_perf`). */
  url: string;
  /** URL de um banco com o mesmo nome de usuário, para criar e apagar outros bancos. */
  urlDe(banco: string): string;
  /** `SELECT version()` e as configurações que pesam na medição. */
  versao: string;
  configuracoes: string[];
  /**
   * Liga o auto_explain (ANALYZE e BUFFERS, sem os valores dos parâmetros) para as sessões NOVAS do banco: uma fração
   * `amostra` das consultas (1 = todas) tem o plano gravado no log do PostgreSQL, com o SQL exato que a API mandou.
   */
  ligarAutoExplain(banco: string, amostra: number): Promise<void>;
  /** Os planos gravados pelo auto_explain desde a subida (ou desde `esquecerPlanos`) cujo texto contém `trecho`. */
  planos(trecho: string): string[];
  esquecerPlanos(): void;
  parar(): Promise<void>;
}

const BANCO = "falcao_perf";

export async function subirPostgresDeMedicao(): Promise<PostgresDeMedicao> {
  const compose = readFileSync(new URL("../../../docker-compose.yml", import.meta.url), "utf8");
  const { imagem, argumentosDoInitdb, configuracoes } = lerPostgresDoCompose(compose);
  // Nunca "medicao": com o usuário igual ao nome do schema, o search_path ("$user", public) poria as tabelas lá.
  const usuario = "perf";
  const senha = randomBytes(18).toString("hex");

  const container: StartedPostgreSqlContainer = await new PostgreSqlContainer(imagem)
    .withDatabase(BANCO)
    .withUsername(usuario)
    .withPassword(senha)
    .withEnvironment({ POSTGRES_INITDB_ARGS: argumentosDoInitdb })
    // O compose pede 256 MB de memória compartilhada (consultas em paralelo).
    .withSharedMemorySize(256 * 1024 * 1024)
    .withCommand(["postgres", ...configuracoes.flatMap((configuracao) => ["-c", configuracao])])
    .start();

  // O log do PostgreSQL, guardado desde a subida (o auto_explain escreve os planos nele).
  let log = "";
  (await container.logs()).on("data", (pedaco: Buffer | string) => {
    log += pedaco.toString();
  });

  const urlDe = (banco: string) =>
    `postgresql://${usuario}:${senha}@${container.getHost()}:${String(container.getPort())}/${banco}`;
  const url = urlDe(BANCO);

  const cliente = new pg.Client({ connectionString: url });
  await cliente.connect();
  try {
    await cliente.query("CREATE SCHEMA IF NOT EXISTS medicao");
    await cliente.query("CREATE EXTENSION IF NOT EXISTS pg_stat_statements WITH SCHEMA medicao");
  } finally {
    await cliente.end();
  }

  // Migrations pelo CLI do Prisma, o mesmo comando da produção.
  const pastaDaApi = fileURLToPath(new URL("../../../", import.meta.url));
  const cliDoPrisma = createRequire(import.meta.url).resolve("prisma/build/index.js");
  execFileSync(process.execPath, [cliDoPrisma, "migrate", "deploy"], {
    cwd: pastaDaApi,
    env: { ...process.env, DATABASE_URL: url },
    stdio: "pipe",
  });

  const leitor = new pg.Client({ connectionString: url });
  await leitor.connect();
  let versao: string;
  let lidas: string[];
  try {
    versao = (await leitor.query<{ versao: string }>("SELECT version() AS versao")).rows[0]?.versao ?? "";
    lidas = (
      await leitor.query<{ linha: string }>(
        `SELECT name || '=' || setting || coalesce(unit, '') AS linha FROM pg_settings
         WHERE name IN ('shared_buffers', 'effective_cache_size', 'random_page_cost', 'jit', 'fsync',
                        'synchronous_commit', 'max_connections', 'work_mem', 'max_parallel_workers_per_gather')
         ORDER BY name`,
      )
    ).rows.map((linha) => linha.linha);
  } finally {
    await leitor.end();
  }

  return {
    url,
    urlDe,
    versao,
    configuracoes: lidas,
    ligarAutoExplain: async (banco, amostra) => {
      const admin = new pg.Client({ connectionString: url });
      await admin.connect();
      try {
        // Nomes e números fixos daqui (não vêm de fora); o ALTER DATABASE não aceita parâmetro.
        if (!/^[a-z_]+$/.test(banco) || !(amostra > 0 && amostra <= 1)) throw new Error("banco ou amostra inválidos");
        for (const ajuste of [
          "session_preload_libraries = 'auto_explain'",
          "auto_explain.log_min_duration = 0",
          "auto_explain.log_analyze = on",
          "auto_explain.log_buffers = on",
          "auto_explain.log_timing = on",
          "auto_explain.log_parameter_max_length = 0",
          `auto_explain.sample_rate = ${String(amostra)}`,
        ]) {
          await admin.query(`ALTER DATABASE ${banco} SET ${ajuste}`);
        }
      } finally {
        await admin.end();
      }
    },
    planos: (trecho) =>
      log
        .split(/^.*LOG:\s+duration: /m)
        .slice(1)
        .map((bloco) => `duration: ${bloco.split(/\n(?=\S)/)[0] ?? ""}`)
        .filter((bloco) => bloco.includes(trecho)),
    esquecerPlanos: () => {
      log = "";
    },
    parar: async () => {
      await container.stop();
    },
  };
}

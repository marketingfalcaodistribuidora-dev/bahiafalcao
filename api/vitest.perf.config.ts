// Medição de performance (spec 000, CA8.1 e CA8.2; plano §7; spec 002, T016). Separada dos testes comuns:
// sem cobertura (a instrumentação distorce o tempo), um arquivo por vez e fora do `npm test`.
// Cada arquivo sobe o PRÓPRIO PostgreSQL descartável (Testcontainers), com a imagem e as configurações do
// docker-compose e a gravação em disco ligada; nunca toca no banco de desenvolvimento. A API roda compilada noutro
// processo (tests/perf/apoio/). Variáveis: PERF_CPUS (1, 2 ou todas), PERF_RODADAS, PERF_DURACAO_MS,
// PERF_AQUECIMENTO_MS e PERF_SAIDA (onde fica o JSON bruto). Resultados resumidos em docs/perf/.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/perf/**/*.perf.ts"],
    fileParallelism: false,
    testTimeout: 300_000,
    // A preparação compila a API, sobe o banco, semeia o volume e sobe o processo da API.
    hookTimeout: 600_000,
    passWithNoTests: true,
  },
});

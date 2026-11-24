// Avisos do ambiente na subida (spec 002, T003; plano §1). O hash de senha usa o pool de threads do
// Node (4 por padrão). Com 2 hashes simultâneos, sobra pouca folga para DNS, arquivos e compressão;
// por isso se pede UV_THREADPOOL_SIZE=8. O Node só lê a variável antes do primeiro uso do pool, então
// a API não corrige sozinha: o servidor registra o aviso no log.

const THREADS_MINIMAS = 8;

export function avisosDoAmbiente(env: Record<string, string | undefined>): string[] {
  const avisos: string[] = [];
  const threads = Number(env["UV_THREADPOOL_SIZE"]);
  if (!Number.isInteger(threads) || threads < THREADS_MINIMAS) {
    avisos.push(
      `UV_THREADPOOL_SIZE não está definida (ou é menor que ${String(THREADS_MINIMAS)}): o hash de senha divide o pool de threads do Node com DNS e arquivos. Defina UV_THREADPOOL_SIZE=${String(THREADS_MINIMAS)} no api/.env.`,
    );
  }
  return avisos;
}

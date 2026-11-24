// Avisos do ambiente na subida (spec 002, T003; plano §1): o hash de senha usa o pool de threads do
// Node. Com o padrão (4 threads), 2 hashes simultâneos deixam pouca folga para DNS, arquivos e
// compressão; por isso se pede UV_THREADPOOL_SIZE=8. O Node só lê a variável antes do primeiro uso do
// pool, então a API não consegue corrigir sozinha: ela avisa no log.
import { describe, expect, it } from "vitest";
import { avisosDoAmbiente } from "../../../src/config/avisos.js";

describe("avisosDoAmbiente", () => {
  it("não avisa nada com UV_THREADPOOL_SIZE de 8 ou mais", () => {
    expect(avisosDoAmbiente({ UV_THREADPOOL_SIZE: "8" })).toEqual([]);
    expect(avisosDoAmbiente({ UV_THREADPOOL_SIZE: "16" })).toEqual([]);
  });

  it("avisa quando a variável falta", () => {
    expect(avisosDoAmbiente({})).toEqual([
      "UV_THREADPOOL_SIZE não está definida (ou é menor que 8): o hash de senha divide o pool de threads do Node com DNS e arquivos. Defina UV_THREADPOOL_SIZE=8 no api/.env.",
    ]);
  });

  it.each(["4", "7", "abc", "", "0"])("avisa com UV_THREADPOOL_SIZE=%s (menor que 8 ou inválida)", (valor) => {
    expect(avisosDoAmbiente({ UV_THREADPOOL_SIZE: valor })).toHaveLength(1);
  });
});

// Retry-After no 503 (spec 002, T003; CA5.8): quando o serviço manda esperar (fila de hash cheia),
// a resposta traz o cabeçalho com os segundos, no formato único de erro da Fase 0.
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { ErroIndisponivel } from "../../../src/shared/erros.js";
import { appDeTeste } from "./apoio-app.js";

let app: FastifyInstance | undefined;
afterEach(() => app?.close());

const ROTA = {
  config: { acesso: "publico" as const },
  schema: { response: { 200: z.object({ ok: z.boolean() }) } },
};

describe("503 com Retry-After", () => {
  it("manda esperar o número de segundos que o erro informa", async () => {
    ({ app } = await appDeTeste());
    app.get("/teste/cheio", ROTA, () => {
      throw new ErroIndisponivel(3);
    });

    const resposta = await app.inject({ method: "GET", url: "/teste/cheio" });

    expect(resposta.statusCode).toBe(503);
    expect(resposta.headers["retry-after"]).toBe("3");
    expect(resposta.json()).toMatchObject({ erro: "indisponivel" });
  });

  it("sem número, o 503 não leva Retry-After (o caso do banco fora do ar)", async () => {
    ({ app } = await appDeTeste());
    app.get("/teste/banco-fora", ROTA, () => {
      throw new ErroIndisponivel();
    });

    const resposta = await app.inject({ method: "GET", url: "/teste/banco-fora" });

    expect(resposta.statusCode).toBe(503);
    expect(resposta.headers["retry-after"]).toBeUndefined();
  });
});

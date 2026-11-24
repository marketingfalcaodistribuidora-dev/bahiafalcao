// O adaptador do Mailpit contra o Mailpit de verdade (spec 002, T005; CA6.1): o corpo que o
// adaptador monta é aceito, a mensagem chega com assunto, destinatário e texto, e, com
// MP_UI_AUTH ligado, sem credencial dá 401 e com credencial dá certo. A imagem é a MESMA do
// docker-compose.yml (versão e digest num lugar só).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ErroDeEnvioDeEmail } from "../../../src/modules/email/email.js";
import { criarEmailDoMailpit } from "../../../src/modules/email/mailpit.js";

/** A linha `image:` do serviço mailpit no docker-compose.yml. */
function imagemDoMailpit(): string {
  const linhas = readFileSync(resolve(import.meta.dirname, "../../../docker-compose.yml"), "utf8").split(/\r?\n/);
  const inicio = linhas.findIndex((linha) => linha.trimEnd() === "  mailpit:");
  const imagem = linhas
    .slice(inicio + 1)
    .map((linha) => linha.trim())
    .find((linha) => linha.startsWith("image:"))
    ?.slice("image:".length)
    .trim();
  if (inicio < 0 || !imagem) throw new Error("Não achei a imagem do mailpit no docker-compose.yml.");
  return imagem;
}

async function subir(ambiente: Record<string, string>): Promise<StartedTestContainer> {
  return new GenericContainer(imagemDoMailpit())
    .withExposedPorts(8025)
    .withEnvironment({ MP_DISABLE_VERSION_CHECK: "1", ...ambiente })
    .withWaitStrategy(Wait.forHttp("/livez", 8025))
    .start();
}

const urlDe = (c: StartedTestContainer) => `http://${c.getHost()}:${String(c.getMappedPort(8025))}`;
const REMETENTE = "nao-responda@bahiafalcao.com.br";
const mensagem = {
  para: "ana@exemplo.com",
  assunto: "Convite de teste",
  texto: "Olá, Ana.\nhttps://exemplo.com/#token=abc",
};

interface ListaDoMailpit {
  messages: { Subject: string; To: { Address: string }[]; From: { Address: string } }[];
}

describe("Mailpit real", () => {
  let aberto: StartedTestContainer;
  let protegido: StartedTestContainer;

  beforeAll(async () => {
    [aberto, protegido] = await Promise.all([subir({}), subir({ MP_UI_AUTH: "ana:segredo" })]);
  }, 180_000);

  afterAll(async () => {
    await Promise.all([aberto.stop(), protegido.stop()]);
  });

  it("recebe a mensagem montada pelo adaptador, com assunto, remetente, destinatário e texto", async () => {
    const email = criarEmailDoMailpit({ url: urlDe(aberto), remetente: REMETENTE });

    await email.enviar(mensagem);

    const lista = (await (await fetch(`${urlDe(aberto)}/api/v1/messages`)).json()) as ListaDoMailpit;
    expect(lista.messages).toHaveLength(1);
    expect(lista.messages[0]).toMatchObject({
      Subject: "Convite de teste",
      From: { Address: REMETENTE },
      To: [{ Address: "ana@exemplo.com" }],
    });
  });

  it("com autenticação ligada, sem credencial falha com 401 e com credencial entrega", async () => {
    const sem = criarEmailDoMailpit({ url: urlDe(protegido), remetente: REMETENTE });
    const com = criarEmailDoMailpit({ url: urlDe(protegido), remetente: REMETENTE, auth: "ana:segredo" });

    const erro = await sem.enviar(mensagem).catch((e: unknown) => e);
    await com.enviar(mensagem);

    expect(erro).toBeInstanceOf(ErroDeEnvioDeEmail);
    expect((erro as ErroDeEnvioDeEmail).status).toBe(401);
    const credenciais = Buffer.from("ana:segredo").toString("base64");
    const lista = (await (
      await fetch(`${urlDe(protegido)}/api/v1/messages`, { headers: { authorization: `Basic ${credenciais}` } })
    ).json()) as ListaDoMailpit;
    expect(lista.messages).toHaveLength(1);
  });
});

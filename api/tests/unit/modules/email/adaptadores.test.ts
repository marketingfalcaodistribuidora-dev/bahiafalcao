// Adaptadores de e-mail (spec 002, T005; RN19; CA6.1, CA6.3, CA6.5): Resend (produção) e Mailpit
// (local) por HTTP com `fetch`, sem pacote novo, e o de memória dos testes. A rede é a fronteira
// externa: aqui entra um fetch falso. Sempre com tempo limite, sempre soltando o corpo da resposta
// (o socket volta ao pool), e a mensagem de erro nunca traz a chave nem o endereço.
import { describe, expect, it, vi } from "vitest";
import { criarEmailDaConfiguracao } from "../../../../src/modules/email/adaptador.js";
import { ErroDeEnvioDeEmail, LIMITE_PADRAO_MS, type Mensagem } from "../../../../src/modules/email/email.js";
import { criarEmailDoMailpit } from "../../../../src/modules/email/mailpit.js";
import { EmailDeMemoria } from "../../../../src/modules/email/memoria.js";
import { criarEmailDoResend } from "../../../../src/modules/email/resend.js";

const mensagem: Mensagem = { para: "ana@exemplo.com", assunto: "Assunto de teste", texto: "Texto de teste" };
const REMETENTE = "nao-responda@bahiafalcao.com.br";

/** Uma resposta falsa com o status dado e um corpo que registra o cancelamento. */
function respostaFalsa(status: number) {
  const cancelar = vi.fn(() => Promise.resolve());
  const resposta = { ok: status >= 200 && status < 300, status, body: { cancel: cancelar } } as unknown as Response;
  return { resposta, cancelar };
}

/** Um fetch que devolve a resposta dada e guarda a chamada. */
function fetchQueResponde(status: number) {
  const { resposta, cancelar } = respostaFalsa(status);
  const falso = vi.fn<typeof fetch>(() => Promise.resolve(resposta));
  return { fetch: falso, chamada: () => falso.mock.calls[0], cancelar };
}

/** Um fetch que nunca responde, mas obedece ao sinal de tempo limite. */
const fetchQueNuncaResponde = vi.fn(
  (_url: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolver, rejeitar) => {
      init?.signal?.addEventListener("abort", () => {
        rejeitar(new Error("tempo esgotado"));
      });
    }),
) as unknown as typeof fetch;

describe("adaptador escolhido pelo EMAIL_PROVEDOR (plano, tabela de variáveis)", () => {
  it("provedor resend com a chave: envia pela API do Resend", async () => {
    const { fetch, chamada } = fetchQueResponde(200);
    const configuracao = {
      provedor: "resend" as const,
      resendApiKey: "chave-de-teste",
      mailpitUrl: "http://127.0.0.1:8025",
      remetente: REMETENTE,
    };

    await criarEmailDaConfiguracao(configuracao, { fetch }).enviar(mensagem);

    expect(chamada()?.[0]).toBe("https://api.resend.com/emails");
  });

  it("provedor mailpit: envia para o Mailpit da configuração", async () => {
    const { fetch, chamada } = fetchQueResponde(200);
    const configuracao = { provedor: "mailpit" as const, mailpitUrl: "http://127.0.0.1:8025", remetente: REMETENTE };

    await criarEmailDaConfiguracao(configuracao, { fetch }).enviar(mensagem);

    expect(chamada()?.[0]).toBe("http://127.0.0.1:8025/api/v1/send");
  });

  it("provedor resend sem a chave: recusa, em vez de cair no Mailpit sem avisar", () => {
    const configuracao = { provedor: "resend" as const, mailpitUrl: "http://127.0.0.1:8025", remetente: REMETENTE };

    expect(() => criarEmailDaConfiguracao(configuracao)).toThrow(/RESEND_API_KEY/);
  });
});

describe("regras comuns do envio (plano §1, decisão 31)", () => {
  it("o tempo limite padrão é de 5 s: o convite espera o envio dentro da requisição", () => {
    expect(LIMITE_PADRAO_MS).toBe(5000);
  });

  it.each([
    ["Resend", (fetch: typeof globalThis.fetch) => criarEmailDoResend({ chave: "c", remetente: REMETENTE, fetch })],
    [
      "Mailpit",
      (fetch: typeof globalThis.fetch) =>
        criarEmailDoMailpit({ url: "http://127.0.0.1:8025", remetente: REMETENTE, auth: "ana:segredo", fetch }),
    ],
  ])("%s não segue redirecionamento (nada de Authorization indo para outro lugar)", async (_nome, criar) => {
    const { fetch, chamada } = fetchQueResponde(200);

    await criar(fetch).enviar(mensagem);

    expect(chamada()?.[1]?.redirect).toBe("error");
  });

  it("um corpo que não consegue ser solto não vira erro de envio", async () => {
    const resposta = {
      ok: true,
      status: 200,
      body: { cancel: () => Promise.reject(new Error("socket fechado")) },
    } as unknown as Response;
    const fetch = vi.fn(() => Promise.resolve(resposta)) as unknown as typeof globalThis.fetch;

    await expect(
      criarEmailDoResend({ chave: "c", remetente: REMETENTE, fetch }).enviar(mensagem),
    ).resolves.toBeUndefined();
  });
});

describe("Resend", () => {
  it("manda um POST com a chave, o remetente e o texto puro, com tempo limite", async () => {
    const { fetch, chamada } = fetchQueResponde(200);
    const email = criarEmailDoResend({ chave: "chave-do-resend", remetente: REMETENTE, fetch });

    await email.enviar(mensagem);

    const [url, init] = chamada() ?? [];
    expect(url).toBe("https://api.resend.com/emails");
    expect(init?.method).toBe("POST");
    expect(init?.headers).toMatchObject({
      authorization: "Bearer chave-do-resend",
      "content-type": "application/json",
    });
    expect(JSON.parse(init?.body as string)).toEqual({
      from: "Falcão Distribuidora <nao-responda@bahiafalcao.com.br>",
      to: ["ana@exemplo.com"],
      subject: "Assunto de teste",
      text: "Texto de teste",
    });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("solta o corpo da resposta, que não é lido", async () => {
    const { fetch, cancelar } = fetchQueResponde(200);

    await criarEmailDoResend({ chave: "chave-do-resend", remetente: REMETENTE, fetch }).enviar(mensagem);

    expect(cancelar).toHaveBeenCalledOnce();
  });

  it("falha com o status e sem a chave nem o endereço na mensagem, soltando o corpo mesmo assim", async () => {
    const { fetch, cancelar } = fetchQueResponde(500);
    const email = criarEmailDoResend({ chave: "chave-do-resend", remetente: REMETENTE, fetch });

    const erro = await email.enviar(mensagem).catch((e: unknown) => e);

    expect(erro).toBeInstanceOf(ErroDeEnvioDeEmail);
    expect((erro as ErroDeEnvioDeEmail).status).toBe(500);
    expect((erro as Error).message).toBe("O serviço de e-mail respondeu HTTP 500.");
    expect(cancelar).toHaveBeenCalledOnce();
  });

  it("falha de rede vira o mesmo erro, sem repetir nada da mensagem", async () => {
    const fetch = vi.fn(() =>
      Promise.reject(new TypeError("fetch failed para ana@exemplo.com")),
    ) as unknown as typeof globalThis.fetch;
    const email = criarEmailDoResend({ chave: "chave-do-resend", remetente: REMETENTE, fetch });

    const erro = await email.enviar(mensagem).catch((e: unknown) => e);

    expect(erro).toBeInstanceOf(ErroDeEnvioDeEmail);
    expect((erro as Error).message).toBe("Não foi possível falar com o serviço de e-mail.");
    expect((erro as ErroDeEnvioDeEmail).status).toBeUndefined();
  });

  it("serviço lento: desiste no tempo limite", async () => {
    const email = criarEmailDoResend({
      chave: "chave-do-resend",
      remetente: REMETENTE,
      fetch: fetchQueNuncaResponde,
      limiteMs: 20,
    });

    const erro = await email.enviar(mensagem).catch((e: unknown) => e);

    expect(erro).toBeInstanceOf(ErroDeEnvioDeEmail);
    expect((erro as Error).message).toBe("Não foi possível falar com o serviço de e-mail.");
  });
});

describe("Mailpit", () => {
  it("manda um POST para a API de envio, com remetente, destinatário e texto puro", async () => {
    const { fetch, chamada } = fetchQueResponde(200);
    const email = criarEmailDoMailpit({ url: "http://127.0.0.1:8025", remetente: REMETENTE, fetch });

    await email.enviar(mensagem);

    const [url, init] = chamada() ?? [];
    expect(url).toBe("http://127.0.0.1:8025/api/v1/send");
    expect(init?.method).toBe("POST");
    expect(init?.headers).toEqual({ "content-type": "application/json" });
    expect(JSON.parse(init?.body as string)).toEqual({
      From: { Email: REMETENTE, Name: "Falcão Distribuidora" },
      To: [{ Email: "ana@exemplo.com" }],
      Subject: "Assunto de teste",
      Text: "Texto de teste",
    });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("com usuário e senha (MAILPIT_AUTH), manda a autenticação básica", async () => {
    const { fetch, chamada } = fetchQueResponde(200);
    const email = criarEmailDoMailpit({
      url: "http://127.0.0.1:8025",
      remetente: REMETENTE,
      auth: "ana:segredo",
      fetch,
    });

    await email.enviar(mensagem);

    const credenciais = Buffer.from("ana:segredo").toString("base64");
    expect((chamada()?.[1]?.headers as Record<string, string>)["authorization"]).toBe(`Basic ${credenciais}`);
  });

  it("solta o corpo e falha com o status, sem repetir o endereço", async () => {
    const { fetch, cancelar } = fetchQueResponde(401);
    const email = criarEmailDoMailpit({ url: "http://127.0.0.1:8025", remetente: REMETENTE, fetch });

    const erro = await email.enviar(mensagem).catch((e: unknown) => e);

    expect(erro).toBeInstanceOf(ErroDeEnvioDeEmail);
    expect((erro as ErroDeEnvioDeEmail).status).toBe(401);
    expect(cancelar).toHaveBeenCalledOnce();
  });

  it("serviço fora ou lento: o mesmo erro genérico", async () => {
    const email = criarEmailDoMailpit({
      url: "http://127.0.0.1:8025",
      remetente: REMETENTE,
      fetch: fetchQueNuncaResponde,
      limiteMs: 20,
    });

    const erro = await email.enviar(mensagem).catch((e: unknown) => e);

    expect((erro as Error).message).toBe("Não foi possível falar com o serviço de e-mail.");
  });
});

describe("EmailDeMemoria (os testes das outras tarefas)", () => {
  it("guarda o que foi enviado, na ordem", async () => {
    const email = new EmailDeMemoria();

    await email.enviar(mensagem);
    await email.enviar({ ...mensagem, assunto: "Outro" });

    expect(email.enviadas.map((m) => m.assunto)).toEqual(["Assunto de teste", "Outro"]);
  });

  it("pode ser posto para falhar, e então não guarda nada", async () => {
    const email = new EmailDeMemoria();
    email.falhando = true;

    const erro = await email.enviar(mensagem).catch((e: unknown) => e);

    expect(erro).toBeInstanceOf(ErroDeEnvioDeEmail);
    expect(email.enviadas).toEqual([]);
  });
});

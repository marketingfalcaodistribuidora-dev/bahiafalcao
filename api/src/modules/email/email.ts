// Envio de e-mail (spec 002, T005; RN19; CA6.1, CA6.3, CA6.5).
// A interface que o resto da API conhece (`EmailSender`) e o envio por HTTP que os adaptadores
// do Resend e do Mailpit compartilham: POST com tempo limite, corpo da resposta sempre solto (o
// socket volta ao pool) e erro com mensagem fixa, que nunca repete chave, endereço nem texto.

export interface Mensagem {
  para: string;
  assunto: string;
  /** Texto puro: nada de HTML, e o nome da pessoa nunca vai no assunto. */
  texto: string;
}

export interface EmailSender {
  enviar(mensagem: Mensagem): Promise<void>;
}

export class ErroDeEnvioDeEmail extends Error {
  constructor(
    mensagem: string,
    readonly status?: number,
  ) {
    super(mensagem);
    this.name = "ErroDeEnvioDeEmail";
  }
}

export const NOME_DO_REMETENTE = "Falcão Distribuidora";
/** O convite espera o envio dentro da requisição (plano §1, decisão 31). */
export const LIMITE_PADRAO_MS = 5000;

export async function postarJson({
  fetch: buscar,
  url,
  headers,
  corpo,
  limiteMs,
}: {
  fetch: typeof fetch;
  url: string;
  headers: Record<string, string>;
  corpo: unknown;
  limiteMs: number;
}): Promise<void> {
  let resposta: Response;
  try {
    resposta = await buscar(url, {
      method: "POST",
      headers,
      body: JSON.stringify(corpo),
      redirect: "error",
      signal: AbortSignal.timeout(limiteMs),
    });
  } catch {
    throw new ErroDeEnvioDeEmail("Não foi possível falar com o serviço de e-mail.");
  }
  await resposta.body?.cancel().catch(() => undefined);
  if (!resposta.ok) {
    throw new ErroDeEnvioDeEmail(`O serviço de e-mail respondeu HTTP ${String(resposta.status)}.`, resposta.status);
  }
}

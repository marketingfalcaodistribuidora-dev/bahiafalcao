// Adaptador do Mailpit (desenvolvimento local), pela API HTTP de envio (spec 002, T005; RN19).
// Com `auth` ("usuario:senha", o mesmo MP_UI_AUTH do compose) manda a autenticação básica.
import { type EmailSender, LIMITE_PADRAO_MS, NOME_DO_REMETENTE, postarJson } from "./email.js";

export function criarEmailDoMailpit({
  url,
  remetente,
  auth,
  fetch: buscar = fetch,
  limiteMs = LIMITE_PADRAO_MS,
}: {
  url: string;
  remetente: string;
  auth?: string;
  fetch?: typeof fetch;
  limiteMs?: number;
}): EmailSender {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (auth) headers["authorization"] = `Basic ${Buffer.from(auth).toString("base64")}`;
  return {
    enviar: ({ para, assunto, texto }) =>
      postarJson({
        fetch: buscar,
        url: `${url.replace(/\/+$/, "")}/api/v1/send`,
        headers,
        corpo: {
          From: { Email: remetente, Name: NOME_DO_REMETENTE },
          To: [{ Email: para }],
          Subject: assunto,
          Text: texto,
        },
        limiteMs,
      }),
  };
}

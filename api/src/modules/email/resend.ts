// Adaptador do Resend (produção), por HTTP com `fetch`, sem pacote novo (spec 002, T005; RN19).
import { type EmailSender, LIMITE_PADRAO_MS, NOME_DO_REMETENTE, postarJson } from "./email.js";

export function criarEmailDoResend({
  chave,
  remetente,
  fetch: buscar = fetch,
  limiteMs = LIMITE_PADRAO_MS,
}: {
  chave: string;
  remetente: string;
  fetch?: typeof fetch;
  limiteMs?: number;
}): EmailSender {
  return {
    enviar: ({ para, assunto, texto }) =>
      postarJson({
        fetch: buscar,
        url: "https://api.resend.com/emails",
        headers: { authorization: `Bearer ${chave}`, "content-type": "application/json" },
        corpo: { from: `${NOME_DO_REMETENTE} <${remetente}>`, to: [para], subject: assunto, text: texto },
        limiteMs,
      }),
  };
}

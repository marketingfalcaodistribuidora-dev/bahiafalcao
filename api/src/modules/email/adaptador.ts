// O adaptador de e-mail da configuração (spec 002, T005 e T013): Resend em produção (com a chave), Mailpit no
// ambiente local. Usado pelo servidor e pelos comandos de instalação, para os dois mandarem e-mail do mesmo jeito.
import type { ConfiguracaoDeEmail } from "../../config/env.js";
import type { EmailSender } from "./email.js";
import { criarEmailDoMailpit } from "./mailpit.js";
import { criarEmailDoResend } from "./resend.js";

export function criarEmailDaConfiguracao(
  email: ConfiguracaoDeEmail,
  { fetch: buscar = fetch }: { fetch?: typeof fetch } = {},
): EmailSender {
  if (email.provedor === "resend") {
    // O env.ts já exige a chave; se mesmo assim faltar, falha em vez de mandar e-mail de produção ao Mailpit.
    if (!email.resendApiKey) throw new Error("EMAIL_PROVEDOR=resend exige RESEND_API_KEY.");
    return criarEmailDoResend({ chave: email.resendApiKey, remetente: email.remetente, fetch: buscar });
  }
  return criarEmailDoMailpit({
    url: email.mailpitUrl,
    remetente: email.remetente,
    fetch: buscar,
    ...(email.mailpitAuth && { auth: email.mailpitAuth }),
  });
}

// O adaptador de e-mail da configuração (spec 002, T005 e T013): Resend em produção (com a chave), Mailpit no
// ambiente local. Usado pelo servidor e pelos comandos de instalação, para os dois mandarem e-mail do mesmo jeito.
import type { ConfiguracaoDeEmail } from "../../config/env.js";
import type { EmailSender } from "./email.js";
import { criarEmailDoMailpit } from "./mailpit.js";
import { criarEmailDoResend } from "./resend.js";

export function criarEmailDaConfiguracao(email: ConfiguracaoDeEmail): EmailSender {
  if (email.provedor === "resend" && email.resendApiKey) {
    return criarEmailDoResend({ chave: email.resendApiKey, remetente: email.remetente });
  }
  return criarEmailDoMailpit({
    url: email.mailpitUrl,
    remetente: email.remetente,
    ...(email.mailpitAuth && { auth: email.mailpitAuth }),
  });
}

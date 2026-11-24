// E-mail em memória, para os testes das outras tarefas (spec 002, T005): guarda o que foi
// enviado e pode ser posto para falhar.
import { type EmailSender, ErroDeEnvioDeEmail, type Mensagem } from "./email.js";

export class EmailDeMemoria implements EmailSender {
  readonly enviadas: Mensagem[] = [];
  falhando = false;

  enviar(mensagem: Mensagem): Promise<void> {
    if (this.falhando) {
      return Promise.reject(new ErroDeEnvioDeEmail("Não foi possível falar com o serviço de e-mail."));
    }
    this.enviadas.push(mensagem);
    return Promise.resolve();
  }
}

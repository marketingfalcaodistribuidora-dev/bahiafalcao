// Avisos por e-mail (spec 002, T009; RN19, RN24; CA7.10): saem SEMPRE depois da resposta, pela fila de
// tarefas (faixa "avisos"), e uma falha de envio nunca vira erro de quem fez a ação. Fila cheia (ou
// fechada no desligamento): o aviso é descartado, e então fica o rastro em `atividade`
// (`aviso_descartado`) e no log de segurança, que é o que dá para saber depois (D33). O rastro é gravado
// pela fila do BANCO (nunca direto no pool, que tem só 5 conexões); se ela também recusa, sobra só o log
// de segurança (`atividade_descartada`). Nada aqui guarda ou loga o endereço de e-mail, o link ou o texto.
import type { ConfiguracaoDeAcesso } from "../../config/env.js";
import type { PrismaClient } from "../../generated/prisma/client.js";
import type { Relogio } from "../../shared/relogio.js";
import { registrarAtividade } from "../atividades/atividades.js";
import type { EmailSender } from "../email/email.js";
import type { FilaDeTarefas } from "../email/fila-de-tarefas.js";
import {
  emailDeConfirmacaoDeEmail,
  emailDeContaBloqueada,
  emailDeSenhaAlterada,
  emailDeTrocaConfirmada,
  emailDeTrocaPedida,
  type ligacoesDaAdmin,
} from "../email/modelos.js";
import type { LogDeSeguranca } from "../seguranca/seguranca.js";

interface DadosDaTroca {
  usuarioId: string;
  nome: string;
  emailAntigo: string;
  emailNovo: string;
  ip?: string;
  requisicaoId?: string;
}

export interface Avisos {
  /** O link para CONFIRMAR o e-mail novo, enviado ao endereço novo (T012). */
  confirmacaoDeEmail(dados: {
    usuarioId: string;
    nome: string;
    emailNovo: string;
    token: string;
    ip?: string;
    requisicaoId?: string;
  }): void;
  /** Aviso ao endereço ANTIGO de que pediram a troca (o novo vai mascarado). */
  trocaDeEmailPedida(dados: DadosDaTroca): void;
  /** Aviso ao endereço ANTIGO de que a troca foi confirmada. */
  trocaDeEmailConfirmada(dados: DadosDaTroca): void;
  /** "Sua senha foi alterada" (redefinição por link ou troca em Minha conta), depois da resposta. */
  senhaAlterada(quem: { usuarioId: string; nome: string; email: string; ip?: string; requisicaoId?: string }): void;
  /** "Sua conta foi bloqueada", uma vez por bloqueio, para quem tem conta. */
  contaBloqueada(quem: { usuarioId: string; nome: string; email: string; ip?: string; requisicaoId?: string }): void;
}

export function criarAvisos({
  banco,
  email,
  filaDeEnvio,
  filaDoBanco,
  ligacoes,
  configuracao,
  relogio,
  seguranca,
}: {
  banco: PrismaClient;
  email: EmailSender;
  /** Onde o e-mail é enviado (concorrência 5). */
  filaDeEnvio: FilaDeTarefas;
  /** Onde o rastro em `atividade` é gravado (concorrência 2). */
  filaDoBanco: FilaDeTarefas;
  ligacoes: ReturnType<typeof ligacoesDaAdmin>;
  configuracao: ConfiguracaoDeAcesso;
  relogio: Relogio;
  seguranca: LogDeSeguranca;
}): Avisos {
  /** Agenda o envio; se a fila descartou, deixa o rastro. Nunca lança. */
  function agendarAviso(
    tipo: string,
    destino: { usuarioId: string; ip: string | undefined; requisicaoId: string | undefined },
    montar: () => { para: string; assunto: string; texto: string },
  ): void {
    const aceito = filaDeEnvio.agendar("avisos", async () => {
      try {
        await email.enviar(montar());
        seguranca.registrar("email_enviado", { usuarioId: destino.usuarioId, requisicaoId: destino.requisicaoId });
      } catch {
        seguranca.registrar("email_falhou", { usuarioId: destino.usuarioId, requisicaoId: destino.requisicaoId });
      }
    });
    if (aceito) return;
    seguranca.registrar("aviso_descartado", { usuarioId: destino.usuarioId, requisicaoId: destino.requisicaoId });
    const gravado = filaDoBanco.agendar("avisos", () =>
      registrarAtividade(banco, {
        usuarioId: destino.usuarioId,
        acao: "aviso_descartado",
        resumo: { aviso: tipo },
        ip: destino.ip,
        agora: new Date(relogio.agora()),
      }).catch(() => {
        seguranca.registrar("atividade_falhou", { usuarioId: destino.usuarioId });
      }),
    );
    if (!gravado) seguranca.registrar("atividade_descartada", { usuarioId: destino.usuarioId });
  }

  return {
    confirmacaoDeEmail({ usuarioId, nome, emailNovo, token, ip, requisicaoId }) {
      agendarAviso("confirmacao_de_email", { usuarioId, ip, requisicaoId }, () => ({
        para: emailNovo,
        ...emailDeConfirmacaoDeEmail({
          nome,
          link: ligacoes.confirmarEmail(token),
          minutos: configuracao.linkEmailMin,
        }),
      }));
    },
    trocaDeEmailPedida({ usuarioId, nome, emailAntigo, emailNovo, ip, requisicaoId }) {
      agendarAviso("troca_de_email_pedida", { usuarioId, ip, requisicaoId }, () => ({
        para: emailAntigo,
        ...emailDeTrocaPedida({ nome, emailNovo, linkEsqueci: ligacoes.esqueciSenha() }),
      }));
    },
    trocaDeEmailConfirmada({ usuarioId, nome, emailAntigo, emailNovo, ip, requisicaoId }) {
      agendarAviso("troca_de_email_confirmada", { usuarioId, ip, requisicaoId }, () => ({
        para: emailAntigo,
        ...emailDeTrocaConfirmada({ nome, emailNovo, linkEsqueci: ligacoes.esqueciSenha() }),
      }));
    },
    senhaAlterada({ usuarioId, nome, email: para, ip, requisicaoId }) {
      agendarAviso("senha_alterada", { usuarioId, ip, requisicaoId }, () => ({
        para,
        ...emailDeSenhaAlterada({ nome, linkEsqueci: ligacoes.esqueciSenha() }),
      }));
    },
    contaBloqueada({ usuarioId, nome, email: para, ip, requisicaoId }) {
      agendarAviso("conta_bloqueada", { usuarioId, ip, requisicaoId }, () => ({
        para,
        ...emailDeContaBloqueada({
          nome,
          minutosDePausa: configuracao.bloqueio.pausaMin,
          linkEsqueci: ligacoes.esqueciSenha(),
        }),
      }));
    },
  };
}

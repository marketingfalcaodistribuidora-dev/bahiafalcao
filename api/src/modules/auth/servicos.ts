// Monta os serviços de acesso a partir das peças injetadas (spec 002, T009; plano §1): as duas filas de
// tarefas (banco com concorrência 2, porque o pool de administração tem 5 conexões; envio de e-mail com 5),
// o log de segurança, os avisos e o login. É aqui que o desligamento sabe o que esperar.
import type { FastifyBaseLogger } from "fastify";
import type { Configuracao } from "../../config/env.js";
import type { PrismaClient } from "../../generated/prisma/client.js";
import { derivarSubchaves } from "../../plugins/csrf.js";
import type { Relogio } from "../../shared/relogio.js";
import type { EmailSender } from "../email/email.js";
import { FilaDeTarefas } from "../email/fila-de-tarefas.js";
import { ligacoesDaAdmin } from "../email/modelos.js";
import { criarLogDeSeguranca } from "../seguranca/seguranca.js";
import { criarAvisos } from "./avisos.js";
import type { FilaDeHash } from "./fila-de-hash.js";
import { criarServicoDeLogin, type ServicoDeLogin } from "./login.js";

/** O que a `montarApp` recebe para ligar o acesso (tudo injetado, nada global). */
export interface PecasDeAcesso {
  /** O cliente do pool de administração. */
  banco: PrismaClient;
  email: EmailSender;
  filaDeHash: FilaDeHash;
  /** Hash de uma senha que ninguém conhece (`criarHashFalso`), criado na subida. */
  hashFalso: string;
}

export interface FilasDeTarefas {
  banco: FilaDeTarefas;
  envio: FilaDeTarefas;
  /** Não aceita mais nada (desligamento). */
  fechar(): void;
  /** `true` se as duas esvaziaram dentro do prazo. */
  esvaziar(prazoMs: number): Promise<boolean>;
}

declare module "fastify" {
  interface FastifyInstance {
    /** As filas de segundo plano do acesso (só existe quando o acesso está ligado). */
    filasDeTarefas: FilasDeTarefas;
  }
}

/** Quanto o desligamento espera os avisos e registros pendentes. */
export const PRAZO_DO_DESLIGAMENTO_MS = 5000;

export function montarServicosDeAcesso({
  logger,
  configuracao,
  relogio,
  pecas,
}: {
  logger: FastifyBaseLogger;
  configuracao: Configuracao;
  relogio: Relogio;
  pecas: PecasDeAcesso;
}): { login: ServicoDeLogin; filas: FilasDeTarefas } {
  const seguranca = criarLogDeSeguranca(logger);
  const subchaves = derivarSubchaves(configuracao.acesso.segredo);
  const agora = () => relogio.agora();

  // Só nome e faixa vão ao log: nunca a mensagem do erro (que pode trazer endereço ou SQL).
  const aoFalhar = () => {
    seguranca.registrar("email_falhou");
  };
  const aoDescartar = (faixa: string, quantas: number) => {
    logger.warn({ canal: "seguranca", evento: "fila_cheia", faixa, descartadas: quantas }, "fila_cheia");
  };
  const maximoPorFaixa = { avisos: 100, esqueci: 20 };
  const filas: Pick<FilasDeTarefas, "banco" | "envio"> = {
    banco: new FilaDeTarefas({ concorrencia: 2, maximoPorFaixa, relogio: agora, aoFalhar, aoDescartar }),
    envio: new FilaDeTarefas({ concorrencia: 5, maximoPorFaixa, relogio: agora, aoFalhar, aoDescartar }),
  };

  const avisos = criarAvisos({
    banco: pecas.banco,
    email: pecas.email,
    fila: filas.envio,
    ligacoes: ligacoesDaAdmin(configuracao.acesso.urlDaAdmin),
    configuracao: configuracao.acesso,
    relogio,
    seguranca,
  });
  const login = criarServicoDeLogin({
    banco: pecas.banco,
    relogio,
    configuracao: configuracao.acesso,
    filaDeHash: pecas.filaDeHash,
    hashFalso: pecas.hashFalso,
    chaveCsrf: subchaves.csrf,
    chaveDoEmail: subchaves.email,
    seguranca,
    avisos,
    filaDeTarefas: filas.banco,
  });

  return {
    login,
    filas: {
      ...filas,
      fechar: () => {
        filas.banco.fechar();
        filas.envio.fechar();
      },
      esvaziar: async (prazoMs) => {
        const [banco, envio] = await Promise.all([filas.banco.esvaziar(prazoMs), filas.envio.esvaziar(prazoMs)]);
        return banco && envio;
      },
    },
  };
}

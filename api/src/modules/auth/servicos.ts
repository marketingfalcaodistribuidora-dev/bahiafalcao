// Monta os serviços de acesso a partir das peças injetadas (spec 002, T009; plano §1): as duas filas de
// tarefas (banco com concorrência 2, porque o pool de administração tem 5 conexões; envio de e-mail com 5),
// o log de segurança, os avisos e o login. É aqui que o desligamento sabe o que esperar.
import { setTimeout as esperar } from "node:timers/promises";
import type { Configuracao } from "../../config/env.js";
import type { PrismaClient } from "../../generated/prisma/client.js";
import { derivarSubchaves } from "../../plugins/csrf.js";
import type { Relogio } from "../../shared/relogio.js";
import type { EmailSender } from "../email/email.js";
import { FilaDeTarefas } from "../email/fila-de-tarefas.js";
import { ligacoesDaAdmin } from "../email/modelos.js";
import { criarLimpeza, type Limpeza } from "../limpeza/limpeza.js";
import { criarLogDeSeguranca, type LoggerMinimo } from "../seguranca/seguranca.js";
import { criarServicoDeMinhaConta, type ServicoDeMinhaConta } from "../minha-conta/servico.js";
import { criarServicoDeUsuarios, type ServicoDeUsuarios } from "../usuarios/servico.js";
import { criarAvisos } from "./avisos.js";
import { criarServicoDeCredenciais, type ServicoDeCredenciais } from "./credenciais.js";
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
    /** A limpeza periódica (só existe quando o acesso está ligado); quem liga o gatilho é o `servidor.ts`. */
    limpeza: Limpeza;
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
  logger: LoggerMinimo;
  configuracao: Configuracao;
  relogio: Relogio;
  pecas: PecasDeAcesso;
}): {
  login: ServicoDeLogin;
  credenciais: ServicoDeCredenciais;
  usuarios: ServicoDeUsuarios;
  minhaConta: ServicoDeMinhaConta;
  filas: FilasDeTarefas;
  limpeza: Limpeza;
} {
  const seguranca = criarLogDeSeguranca(logger);
  const subchaves = derivarSubchaves(configuracao.acesso.segredo);
  const agora = () => relogio.agora();

  // Só nome e faixa vão ao log: nunca a mensagem do erro (que pode trazer endereço ou SQL).
  const aoFalhar = () => {
    seguranca.registrar("email_falhou");
  };
  // Cada fila diz o seu nome no alerta: faltar e-mail e faltar registro de auditoria são problemas diferentes.
  const aoDescartarDa = (fila: string) => (faixa: string, quantidade: number) => {
    seguranca.registrar("fila_cheia", { fila, faixa, quantidade });
  };
  const maximoPorFaixa = { avisos: 100, esqueci: 20 };
  const filas: Pick<FilasDeTarefas, "banco" | "envio"> = {
    banco: new FilaDeTarefas({
      concorrencia: 2,
      maximoPorFaixa,
      relogio: agora,
      aoFalhar,
      aoDescartar: aoDescartarDa("banco"),
    }),
    envio: new FilaDeTarefas({
      concorrencia: 5,
      maximoPorFaixa,
      relogio: agora,
      aoFalhar,
      aoDescartar: aoDescartarDa("envio"),
    }),
  };

  const limpeza = criarLimpeza({
    banco: pecas.banco,
    relogio,
    janelaDoBloqueioMin: configuracao.acesso.bloqueio.janelaMin,
    seguranca,
    pausar: (ms) => esperar(ms),
  });

  const avisos = criarAvisos({
    banco: pecas.banco,
    email: pecas.email,
    filaDeEnvio: filas.envio,
    filaDoBanco: filas.banco,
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
    limpeza,
  });

  const credenciais = criarServicoDeCredenciais({
    banco: pecas.banco,
    relogio,
    configuracao: configuracao.acesso,
    filaDeHash: pecas.filaDeHash,
    chaveCsrf: subchaves.csrf,
    chaveDoEmail: subchaves.email,
    seguranca,
    avisos,
    email: pecas.email,
    ligacoes: ligacoesDaAdmin(configuracao.acesso.urlDaAdmin),
    filaDeEnvio: filas.envio,
    filaDoBanco: filas.banco,
  });

  const usuarios = criarServicoDeUsuarios({
    banco: pecas.banco,
    relogio,
    configuracao: configuracao.acesso,
    email: pecas.email,
    ligacoes: ligacoesDaAdmin(configuracao.acesso.urlDaAdmin),
    seguranca,
    filaDeEnvio: filas.envio,
  });

  const minhaConta = criarServicoDeMinhaConta({
    banco: pecas.banco,
    relogio,
    configuracao: configuracao.acesso,
    filaDeHash: pecas.filaDeHash,
    chaveCsrf: subchaves.csrf,
    seguranca,
    avisos,
    email: pecas.email,
    ligacoes: ligacoesDaAdmin(configuracao.acesso.urlDaAdmin),
    filaDeEnvio: filas.envio,
    filaDoBanco: filas.banco,
  });

  return {
    login,
    credenciais,
    usuarios,
    minhaConta,
    limpeza,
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

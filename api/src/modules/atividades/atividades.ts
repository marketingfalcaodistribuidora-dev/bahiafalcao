// Registro de atividades (spec 002, T009; RN25; CA7.7): quem, quando, o quê e o IP. O `resumo` é um
// JSON curto e estruturado (lista fechada de campos escolhida por quem chama), NUNCA com nome,
// e-mail, senha, token nem link. O histórico não se apaga com a pessoa (a tabela não tem cascata).
import type { Prisma, PrismaClient } from "../../generated/prisma/client.js";

type Cliente = PrismaClient | Prisma.TransactionClient;

export interface Atividade {
  /** Null: ação de um comando de instalação. */
  usuarioId: string | null;
  acao: string;
  alvoTipo?: string;
  alvoId?: string;
  resumo?: Record<string, string | number | boolean | null>;
  ip?: string | undefined;
  agora: Date;
}

export async function registrarAtividade(cliente: Cliente, atividade: Atividade): Promise<void> {
  await cliente.atividade.create({
    data: {
      usuarioId: atividade.usuarioId,
      acao: atividade.acao,
      alvoTipo: atividade.alvoTipo ?? null,
      alvoId: atividade.alvoId ?? null,
      resumo: atividade.resumo ? JSON.stringify(atividade.resumo) : null,
      ip: atividade.ip ?? null,
      criadoEm: atividade.agora,
    },
  });
}

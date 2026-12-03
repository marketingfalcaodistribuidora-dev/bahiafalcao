// Acesso a dados de "Minha conta" (spec 002, T012). Só Prisma e SQL, sem regra: quem decide o que é
// permitido é o `servico.ts`. O que grava recebe uma TRANSAÇÃO.
import type { Prisma, PrismaClient } from "../../generated/prisma/client.js";

type Cliente = PrismaClient | Prisma.TransactionClient;
type Transacao = Prisma.TransactionClient;

export interface MinhaLinha {
  id: string;
  nome: string;
  email: string;
  papel: "admin" | "editor";
  senhaHash: string;
  ultimoAcesso: Date | null;
  criadoEm: Date;
}

/** A pessoa logada com o hash da senha (só para conferir a senha atual; nunca sai da API). Null se não está ativa. */
export async function lerMinhaLinha(cliente: Cliente, id: string): Promise<MinhaLinha | null> {
  const linha = await cliente.usuario.findFirst({
    where: { id, situacao: "ativo" },
    select: { id: true, nome: true, email: true, papel: true, senhaHash: true, ultimoAcesso: true, criadoEm: true },
  });
  if (!linha?.nome || !linha.email || !linha.senhaHash) return null;
  return { ...linha, nome: linha.nome, email: linha.email, senhaHash: linha.senhaHash };
}

/** O e-mail novo de uma troca ainda pendente (link vigente), ou null. */
export async function emailPendente(
  cliente: Cliente,
  { usuarioId, agora }: { usuarioId: string; agora: Date },
): Promise<string | null> {
  const token = await cliente.token.findFirst({
    where: { usuarioId, tipo: "trocar_email", usadoEm: null, invalidadoEm: null, expiraEm: { gt: agora } },
    orderBy: { criadoEm: "desc" },
    select: { emailNovo: true },
  });
  return token?.emailNovo ?? null;
}

/** Alguém (inclusive convidado ou desativado) já tem este e-mail? */
export async function emailEmUso(tx: Transacao, email: string): Promise<boolean> {
  return (await tx.usuario.count({ where: { email } })) > 0;
}

export async function gravarNome(tx: Transacao, { id, nome }: { id: string; nome: string }): Promise<void> {
  await tx.usuario.update({ where: { id }, data: { nome }, select: { id: true } });
}

export async function gravarEmail(tx: Transacao, { id, email }: { id: string; email: string }): Promise<void> {
  await tx.usuario.update({ where: { id }, data: { email }, select: { id: true } });
}

/** Nome e e-mail da pessoa (para os avisos), sem travar. */
export async function lerNomeEEmail(
  tx: Transacao,
  id: string,
): Promise<{ nome: string | null; email: string | null } | null> {
  return tx.usuario.findUnique({ where: { id }, select: { nome: true, email: true } });
}

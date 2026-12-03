// Acesso a dados de "Minha conta" (spec 002, T012). Só Prisma e SQL, sem regra: quem decide o que é
// permitido é o `servico.ts`. O que grava recebe uma TRANSAÇÃO.
import { Prisma, type PrismaClient } from "../../generated/prisma/client.js";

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

/** O que a tela de Minha conta mostra: a pessoa, sem o hash da senha, e o e-mail de uma troca ainda pendente. */
export type MinhaConta = Omit<MinhaLinha, "senhaHash"> & { emailPendente: string | null };

/**
 * A pessoa logada e a troca de e-mail pendente (link vigente, o mais novo) numa consulta só, sem ler o hash da senha.
 * Null se não está ativa.
 */
export async function lerMinhaConta(
  cliente: Cliente,
  { id, agora }: { id: string; agora: Date },
): Promise<MinhaConta | null> {
  const linhas = await cliente.$queryRaw<
    (Omit<MinhaConta, "nome" | "email"> & { nome: string | null; email: string | null })[]
  >(
    Prisma.sql`
    SELECT u.id, u.nome, u.email, u.papel, u.ultimo_acesso AS "ultimoAcesso", u.criado_em AS "criadoEm",
      (SELECT t.email_novo FROM token t
        WHERE t.usuario_id = u.id AND t.tipo = 'trocar_email' AND t.usado_em IS NULL AND t.invalidado_em IS NULL
          AND t.expira_em > ${agora}::timestamptz
        ORDER BY t.criado_em DESC LIMIT 1) AS "emailPendente"
    FROM usuario u WHERE u.id = ${id}::uuid AND u.situacao = 'ativo'`,
  );
  const linha = linhas[0];
  if (!linha?.nome || !linha.email) return null;
  return { ...linha, nome: linha.nome, email: linha.email };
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

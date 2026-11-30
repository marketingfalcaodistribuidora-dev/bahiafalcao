// Acesso a dados dos comandos de instalação (spec 002, T013). Só Prisma e SQL, sem regra: quem decide o que é
// permitido é o `servico.ts`. Tudo corre dentro da transação do serviço, sob a trava dos administradores.
import type { Prisma } from "../../generated/prisma/client.js";

type Transacao = Prisma.TransactionClient;

export async function contarAdministradoresAtivos(tx: Transacao): Promise<number> {
  return tx.usuario.count({ where: { papel: "admin", situacao: "ativo" } });
}

/** Os Administradores convidados que ainda não aceitaram (a instalação que não terminou). */
export function convitesPendentesDeAdmin(tx: Transacao): Promise<{ id: string; email: string | null }[]> {
  return tx.usuario.findMany({ where: { papel: "admin", situacao: "convidado" }, select: { id: true, email: true } });
}

/** A pessoa dona do e-mail, com o que a recuperação precisa conferir. */
export function buscarPorEmail(
  tx: Transacao,
  email: string,
): Promise<{ id: string; nome: string | null; papel: "admin" | "editor"; situacao: string } | null> {
  return tx.usuario.findUnique({ where: { email }, select: { id: true, nome: true, papel: true, situacao: true } });
}

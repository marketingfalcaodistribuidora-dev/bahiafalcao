// Acesso a dados dos usuários para o login (spec 002, T009). Só Prisma, sem regra: quem decide o que
// fazer com o resultado é o `login.ts`. A lista, o convite e a edição de usuários (T011) entram aqui.
import type { Prisma, PrismaClient } from "../../generated/prisma/client.js";

type Cliente = PrismaClient | Prisma.TransactionClient;

export interface UsuarioParaLogin {
  id: string;
  nome: string | null;
  email: string | null;
  papel: "admin" | "editor";
  situacao: "convidado" | "ativo" | "desativado" | "excluido";
  senhaHash: string | null;
  criadoEm: Date;
}

/** Quem tem este e-mail (já normalizado), com o que o login precisa. Nunca devolve ao cliente da API. */
export function buscarParaLogin(cliente: Cliente, email: string): Promise<UsuarioParaLogin | null> {
  return cliente.usuario.findUnique({
    where: { email },
    select: { id: true, nome: true, email: true, papel: true, situacao: true, senhaHash: true, criadoEm: true },
  });
}

/** Zera a contagem de erros e a pausa (login certo, mesmo de conta desativada). */
export async function zerarContagemDeErros(cliente: Cliente, usuarioId: string): Promise<void> {
  await cliente.usuario.update({
    where: { id: usuarioId },
    data: { tentativasFalhas: 0, primeiraFalhaEm: null, bloqueadoAte: null },
  });
}

/**
 * Zera a contagem e grava o último acesso, mas SÓ se a pessoa ainda está ativa. Esse UPDATE espera a trava
 * de uma desativação em andamento e reavalia a condição: se perdeu a corrida, devolve `false` e nenhuma
 * sessão deve nascer (CA4.10).
 */
export async function registrarAcessoSeAtiva(
  tx: Prisma.TransactionClient,
  { usuarioId, agora }: { usuarioId: string; agora: Date },
): Promise<boolean> {
  const linhas = await tx.usuario.updateManyAndReturn({
    where: { id: usuarioId, situacao: "ativo" },
    data: { tentativasFalhas: 0, primeiraFalhaEm: null, bloqueadoAte: null, ultimoAcesso: agora },
    select: { id: true },
  });
  return linhas.length > 0;
}

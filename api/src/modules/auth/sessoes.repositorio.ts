// Acesso a dados das sessões (spec 002, T006). Só Prisma, sem regra: quem decide validade, teto e
// o que mostrar é o `sessoes.ts`. Tudo que apaga ou cria recebe uma transação; "último uso" é uma
// escrita simples e aceita as duas formas.
import type { Prisma, PrismaClient } from "../../generated/prisma/client.js";

type Cliente = PrismaClient | Prisma.TransactionClient;
type Transacao = Prisma.TransactionClient;

export async function inserirSessao(
  tx: Transacao,
  dados: {
    usuarioId: string;
    tokenHash: string;
    criadaEm: Date;
    expiraEm: Date;
    limiteEm: Date;
    lembrar: boolean;
    navegador: string;
    sistema: string;
    ip: string | null;
  },
): Promise<{ id: string }> {
  return tx.sessao.create({
    data: { ...dados, ultimoUso: dados.criadaEm },
    select: { id: true },
  });
}

/** `updateMany`: se a sessão foi revogada no meio do caminho, não é erro (nada a atualizar). */
export async function atualizarUso(
  cliente: Cliente,
  { id, ultimoUso, expiraEm }: { id: string; ultimoUso: Date; expiraEm: Date },
): Promise<void> {
  await cliente.sessao.updateMany({ where: { id }, data: { ultimoUso, expiraEm } });
}

/** Apaga uma sessão, só se for da pessoa. Devolve quantas linhas saíram (0 ou 1). */
export async function apagarDaPessoa(
  tx: Transacao,
  { usuarioId, sessaoId }: { usuarioId: string; sessaoId: string },
): Promise<number> {
  const { count } = await tx.sessao.deleteMany({ where: { id: sessaoId, usuarioId } });
  return count;
}

export async function apagarOutras(
  tx: Transacao,
  { usuarioId, exceto }: { usuarioId: string; exceto: string },
): Promise<number> {
  const { count } = await tx.sessao.deleteMany({ where: { usuarioId, id: { not: exceto } } });
  return count;
}

export async function apagarTodasDaPessoa(tx: Transacao, usuarioId: string): Promise<number> {
  const { count } = await tx.sessao.deleteMany({ where: { usuarioId } });
  return count;
}

/** As sessões ainda vivas da pessoa, da mais recente para a mais antiga, só com o que a tela mostra. */
export function listarVivas(
  cliente: Cliente,
  { usuarioId, agora }: { usuarioId: string; agora: Date },
): Promise<{ id: string; navegador: string | null; sistema: string | null; ultimoUso: Date }[]> {
  return cliente.sessao.findMany({
    where: { usuarioId, expiraEm: { gt: agora } },
    orderBy: { ultimoUso: "desc" },
    select: { id: true, navegador: true, sistema: true, ultimoUso: true },
  });
}

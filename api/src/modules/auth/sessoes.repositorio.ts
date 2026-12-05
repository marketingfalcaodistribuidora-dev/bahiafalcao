// Acesso a dados das sessões (spec 002, T006). Só Prisma, sem regra: quem decide validade, teto e
// o que mostrar é o `sessoes.ts`. Criar e apagar todas recebem uma transação; "último uso" e apagar uma ou as
// outras (um comando só, que não precisa de transação em volta) aceitam as duas formas.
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
  cliente: Cliente,
  { usuarioId, sessaoId }: { usuarioId: string; sessaoId: string },
): Promise<number> {
  const { count } = await cliente.sessao.deleteMany({ where: { id: sessaoId, usuarioId } });
  return count;
}

export async function apagarOutras(
  cliente: Cliente,
  { usuarioId, exceto }: { usuarioId: string; exceto: string },
): Promise<number> {
  const { count } = await cliente.sessao.deleteMany({ where: { usuarioId, id: { not: exceto } } });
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

export interface SessaoComPessoa {
  id: string;
  lembrar: boolean;
  expiraEm: Date;
  limiteEm: Date;
  usuario: { id: string; nome: string | null; email: string | null; papel: "admin" | "editor" };
}

/**
 * A consulta de TODA requisição autenticada: UMA só, que junta a sessão e a pessoa por um JOIN (o
 * Prisma faria duas idas ao banco com `findFirst` e relação; o teste de integração confere que sai
 * um SELECT). Só devolve se a sessão não venceu e a pessoa está ativa; senão, null. Por isso desativar
 * ou excluir alguém derruba a sessão dela na próxima requisição, mesmo com a linha existindo.
 * Usa o índice único de `sessao(token_hash)` e a chave primária de `usuario` (plano §3).
 */
export async function buscarValidaComPessoa(
  cliente: PrismaClient,
  { tokenHash, agora }: { tokenHash: string; agora: Date },
): Promise<SessaoComPessoa | null> {
  const linhas = await cliente.$queryRaw<
    {
      id: string;
      lembrar: boolean;
      expiraEm: Date;
      limiteEm: Date;
      usuarioId: string;
      nome: string | null;
      email: string | null;
      papel: "admin" | "editor";
    }[]
  >`
    SELECT s.id, s.lembrar, s.expira_em AS "expiraEm", s.limite_em AS "limiteEm",
           u.id AS "usuarioId", u.nome, u.email, u.papel
    FROM sessao s
    JOIN usuario u ON u.id = s.usuario_id
    WHERE s.token_hash = ${tokenHash}
      AND s.expira_em > ${agora}::timestamptz
      AND u.situacao = 'ativo'::situacao
    LIMIT 1`;
  const linha = linhas[0];
  if (!linha) return null;
  return {
    id: linha.id,
    lembrar: linha.lembrar,
    expiraEm: linha.expiraEm,
    limiteEm: linha.limiteEm,
    usuario: { id: linha.usuarioId, nome: linha.nome, email: linha.email, papel: linha.papel },
  };
}

/** A sessão ainda existe? Conferida sob a trava da pessoa, depois de um hash demorado. */
export async function sessaoExiste(
  tx: Transacao,
  { usuarioId, sessaoId }: { usuarioId: string; sessaoId: string },
): Promise<boolean> {
  return (await tx.sessao.count({ where: { id: sessaoId, usuarioId } })) > 0;
}

/** A sessão deste hash (de um cookie) é da pessoa? Pelo índice único de `token_hash`. */
export async function sessaoDaPessoaPorHash(
  tx: Transacao,
  { usuarioId, tokenHash }: { usuarioId: string; tokenHash: string },
): Promise<boolean> {
  return (await tx.sessao.count({ where: { tokenHash, usuarioId } })) > 0;
}

/** Apaga a sessão que tem este hash (logout, login com cookie antigo). Devolve quantas saíram (0 ou 1). */
export async function apagarPorHash(cliente: Cliente, tokenHash: string): Promise<number> {
  const { count } = await cliente.sessao.deleteMany({ where: { tokenHash } });
  return count;
}

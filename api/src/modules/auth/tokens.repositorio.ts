// Acesso a dados dos tokens de e-mail (spec 002, T004). Só Prisma e SQL, sem regra: quem decide
// validade, estado esperado da pessoa e o que invalidar é o `tokens.ts`. Tudo que grava recebe uma
// transação (nunca o cliente global); as leituras aceitam as duas formas.
import { Prisma, type PrismaClient } from "../../generated/prisma/client.js";
import type { Situacao, TipoDeToken } from "../../generated/prisma/enums.js";

type Cliente = PrismaClient | Prisma.TransactionClient;
type Transacao = Prisma.TransactionClient;

/** O link vale: do tipo certo, não usado, não invalidado, antes de expirar, de pessoa no estado certo. */
function linkValido(hash: string, tipo: TipoDeToken, situacao: Situacao, agora: Date) {
  return Prisma.sql`
    hash = ${hash}
    AND tipo = ${tipo}::tipo_de_token
    AND usado_em IS NULL
    AND invalidado_em IS NULL
    AND expira_em > ${agora}::timestamptz
    AND EXISTS (
      SELECT 1 FROM usuario
      WHERE usuario.id = token.usuario_id AND usuario.situacao = ${situacao}::situacao
    )`;
}

/** Marca como invalidados os pendentes da pessoa (do tipo, dos tipos, ou todos). */
export async function invalidarPendentes(
  tx: Transacao,
  { usuarioId, tipos, agora }: { usuarioId: string; tipos?: TipoDeToken[]; agora: Date },
): Promise<void> {
  await tx.token.updateMany({
    where: { usuarioId, usadoEm: null, invalidadoEm: null, ...(tipos && { tipo: { in: tipos } }) },
    data: { invalidadoEm: agora },
  });
}

export async function criarToken(
  tx: Transacao,
  dados: {
    usuarioId: string;
    tipo: TipoDeToken;
    hash: string;
    criadoEm: Date;
    expiraEm: Date;
    emailNovo?: string;
  },
): Promise<void> {
  await tx.token.create({
    data: {
      usuarioId: dados.usuarioId,
      tipo: dados.tipo,
      hash: dados.hash,
      criadoEm: dados.criadoEm,
      expiraEm: dados.expiraEm,
      ...(dados.emailNovo !== undefined && { emailNovo: dados.emailNovo }),
    },
    // Sem o `select`, o Prisma devolveria a linha inteira no RETURNING, com o hash do link e o e-mail novo.
    select: { id: true },
  });
}

/** Um UPDATE decide quem usa o link primeiro. Devolve a pessoa e o e-mail novo, ou null. */
export async function marcarComoUsado(
  tx: Transacao,
  { hash, tipo, situacao, agora }: { hash: string; tipo: TipoDeToken; situacao: Situacao; agora: Date },
): Promise<{ usuarioId: string; emailNovo: string | null } | null> {
  const linhas = await tx.$queryRaw<{ usuarioId: string; emailNovo: string | null }[]>`
    UPDATE token SET usado_em = ${agora}::timestamptz
    WHERE ${linkValido(hash, tipo, situacao, agora)}
    RETURNING usuario_id AS "usuarioId", email_novo AS "emailNovo"`;
  return linhas[0] ?? null;
}

/** A pessoa dona de um link que vale, com o que a tela e as regras da senha precisam. */
export interface DonoDoLink {
  usuarioId: string;
  nome: string | null;
  email: string | null;
  papel: "admin" | "editor";
  criadoEm: Date;
}

/**
 * O link vale e de quem é? Não gasta o link. Uma consulta só: o link (pelo índice único do hash) e a pessoa (pela
 * chave primária), com as mesmas condições de `linkValido`.
 */
export async function acharValido(
  cliente: Cliente,
  { hash, tipo, situacao, agora }: { hash: string; tipo: TipoDeToken; situacao: Situacao; agora: Date },
): Promise<DonoDoLink | null> {
  const linhas = await cliente.$queryRaw<DonoDoLink[]>`
    SELECT u.id AS "usuarioId", u.nome, u.email, u.papel, u.criado_em AS "criadoEm"
    FROM token t JOIN usuario u ON u.id = t.usuario_id
    WHERE t.hash = ${hash}
      AND t.tipo = ${tipo}::tipo_de_token
      AND t.usado_em IS NULL
      AND t.invalidado_em IS NULL
      AND t.expira_em > ${agora}::timestamptz
      AND u.situacao = ${situacao}::situacao`;
  return linhas[0] ?? null;
}

/** Quantos links do tipo foram criados para a pessoa depois de `desde` (usados ou invalidados também). */
export function contarCriadosDesde(
  cliente: Cliente,
  { usuarioId, tipo, desde }: { usuarioId: string; tipo: TipoDeToken; desde: Date },
): Promise<number> {
  return cliente.token.count({ where: { usuarioId, tipo, criadoEm: { gt: desde } } });
}

export async function apagarDoUsuario(tx: Transacao, usuarioId: string): Promise<void> {
  await tx.token.deleteMany({ where: { usuarioId } });
}

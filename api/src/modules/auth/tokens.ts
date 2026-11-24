// Tokens de e-mail: convite, redefinição de senha e troca de e-mail (spec 002, T004; RN23;
// CA2.5, CA2.9, CA4.2, CA5.2, CA5.5, CA7.4).
// - 256 bits aleatórios em base64url; o banco guarda só o SHA-256. Como o token é achado pelo hash de
//   um segredo de 256 bits, não há comparação parcial do segredo: não há ataque de tempo.
// - Uso único e atômico: um único UPDATE decide quem usa primeiro, só dentro do prazo e só para a
//   pessoa no estado certo (convidada para o convite; ativa para redefinir e trocar e-mail).
// - Reenviar invalida os anteriores do mesmo tipo MARCANDO `invalidado_em`, sem apagar: a contagem
//   de pedidos por hora (3 por hora no "esqueci a senha") lê `criado_em`.
// - Desativar invalida todos os links da pessoa; excluir apaga (com o e-mail novo, RN8 e RN9).
// Tudo recebe o cliente do Prisma ou a transação: quem chama decide o que roda junto.
import { createHash, randomBytes } from "node:crypto";
import type { Prisma, PrismaClient } from "../../generated/prisma/client.js";

type Cliente = PrismaClient | Prisma.TransactionClient;
type TipoDeToken = "convite" | "redefinir_senha" | "trocar_email";

const UMA_HORA_MS = 60 * 60 * 1000;

export const hashDoToken = (token: string) => createHash("sha256").update(token).digest("hex");

/** Um token novo (para mandar à pessoa) e o hash dele (para guardar). */
export function gerarToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: hashDoToken(token) };
}

/** A situação que a pessoa precisa ter para o link valer. */
const situacaoEsperada = (tipo: TipoDeToken) => (tipo === "convite" ? "convidado" : "ativo");

/**
 * Cria um link e invalida os pendentes do mesmo tipo da mesma pessoa, na mesma transação.
 * Devolve o token (a única vez em que ele existe fora da mão da pessoa).
 */
export async function emitirToken(
  tx: Cliente,
  {
    usuarioId,
    tipo,
    validadeMs,
    agora,
    emailNovo,
  }: {
    usuarioId: string;
    tipo: TipoDeToken;
    validadeMs: number;
    agora: Date;
    /** Só na troca de e-mail, já normalizado (minúsculas, sem espaços). */
    emailNovo?: string;
  },
): Promise<{ token: string }> {
  await tx.token.updateMany({
    where: { usuarioId, tipo, usadoEm: null, invalidadoEm: null },
    data: { invalidadoEm: agora },
  });
  const { token, hash } = gerarToken();
  await tx.token.create({
    data: {
      usuarioId,
      tipo,
      hash,
      criadoEm: agora,
      expiraEm: new Date(agora.getTime() + validadeMs),
      ...(emailNovo !== undefined && { emailNovo }),
    },
  });
  return { token };
}

/**
 * Usa o link, uma vez só: devolve a pessoa (e o e-mail novo, na troca) ou null se o link não vale
 * (inexistente, de outro tipo, vencido, usado, invalidado, ou pessoa no estado errado). A resposta
 * é a mesma para todos esses casos (CA2.5). Vale até o último instante antes de `expira_em`.
 */
export async function consumirToken(
  tx: Cliente,
  { token, tipo, agora }: { token: string; tipo: TipoDeToken; agora: Date },
): Promise<{ usuarioId: string; emailNovo: string | null } | null> {
  const linhas = await tx.$queryRaw<{ usuarioId: string; emailNovo: string | null }[]>`
    UPDATE token SET usado_em = ${agora}::timestamptz
    WHERE hash = ${hashDoToken(token)}
      AND tipo = ${tipo}::tipo_de_token
      AND usado_em IS NULL
      AND invalidado_em IS NULL
      AND expira_em > ${agora}::timestamptz
      AND EXISTS (
        SELECT 1 FROM usuario
        WHERE usuario.id = token.usuario_id AND usuario.situacao = ${situacaoEsperada(tipo)}::situacao
      )
    RETURNING usuario_id AS "usuarioId", email_novo AS "emailNovo"`;
  return linhas[0] ?? null;
}

/**
 * A consulta barata que vem ANTES de calcular qualquer hash (CA5.9): o link vale e de quem é?
 * Não gasta o link. Link falso não custa um hash de 100 ms.
 */
export async function consultarLink(
  cliente: Cliente,
  { token, tipo, agora }: { token: string; tipo: TipoDeToken; agora: Date },
): Promise<{ usuarioId: string } | null> {
  const linhas = await cliente.$queryRaw<{ usuarioId: string }[]>`
    SELECT usuario_id AS "usuarioId" FROM token
    WHERE hash = ${hashDoToken(token)}
      AND tipo = ${tipo}::tipo_de_token
      AND usado_em IS NULL
      AND invalidado_em IS NULL
      AND expira_em > ${agora}::timestamptz
      AND EXISTS (
        SELECT 1 FROM usuario
        WHERE usuario.id = token.usuario_id AND usuario.situacao = ${situacaoEsperada(tipo)}::situacao
      )`;
  return linhas[0] ?? null;
}

/** Quantos links desse tipo a pessoa pediu na última hora, mesmo os já invalidados (CA5.2). */
export function contarPedidosNaUltimaHora(
  cliente: Cliente,
  { usuarioId, tipo, agora }: { usuarioId: string; tipo: TipoDeToken; agora: Date },
): Promise<number> {
  return cliente.token.count({
    where: { usuarioId, tipo, criadoEm: { gt: new Date(agora.getTime() - UMA_HORA_MS) } },
  });
}

/** Invalida os links pendentes da pessoa (todos, ou só dos tipos pedidos). */
export async function invalidarTokensDoUsuario(
  tx: Cliente,
  { usuarioId, agora, tipos }: { usuarioId: string; agora: Date; tipos?: TipoDeToken[] },
): Promise<void> {
  await tx.token.updateMany({
    where: { usuarioId, usadoEm: null, invalidadoEm: null, ...(tipos && { tipo: { in: tipos } }) },
    data: { invalidadoEm: agora },
  });
}

/** Apaga todos os links da pessoa, com o e-mail novo (exclusão, LGPD). */
export async function apagarTokensDoUsuario(tx: Cliente, usuarioId: string): Promise<void> {
  await tx.token.deleteMany({ where: { usuarioId } });
}

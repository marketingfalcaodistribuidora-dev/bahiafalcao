// Bloqueio por tentativas (spec 002, T009; RN11; CA4.5, CA5.1, CA7.3). A tentativa é RESERVADA antes do
// hash, por um único UPDATE (ou INSERT ... ON CONFLICT) atômico que conta e decide: assim oito logins em
// paralelo ganham, no máximo, cinco palpites e nenhuma contagem se perde. Na quinta tentativa o próprio
// UPDATE já grava `bloqueado_ate`; da sexta em diante o UPDATE não casa (a conta está em pausa) e a
// resposta é 423, sem calcular hash. E-mail que não existe usa a tabela `tentativa_desconhecida`, com
// a mesma regra, chaveada por um HMAC do e-mail (nunca o e-mail), para o bloqueio não revelar quem existe.
import { Prisma, type PrismaClient } from "../../generated/prisma/client.js";

type Cliente = PrismaClient | Prisma.TransactionClient;

export interface RegrasDoBloqueio {
  tentativas: number;
  janelaMin: number;
  pausaMin: number;
}

export interface Reserva {
  /** `true`: a conta está em pausa; não há tentativa reservada nem hash a calcular. */
  bloqueada: boolean;
  /** Qual tentativa esta é (1 a `tentativas`). */
  numero: number;
}

const BLOQUEADA: Reserva = { bloqueada: true, numero: 0 };

/**
 * Reserva uma tentativa da conta que existe. A condição de "janela nova" usa as colunas da PRÓPRIA linha
 * (reavaliadas depois de esperar a trava de uma tentativa concorrente), nunca uma leitura à parte.
 */
export async function reservarTentativaDoUsuario(
  cliente: Cliente,
  { usuarioId, agora, regras }: { usuarioId: string; agora: Date; regras: RegrasDoBloqueio },
): Promise<Reserva> {
  const janelaNova = Prisma.sql`(primeira_falha_em IS NULL
    OR primeira_falha_em <= ${agora}::timestamptz - make_interval(mins => ${regras.janelaMin}::int)
    OR bloqueado_ate IS NOT NULL)`;
  const linhas = await cliente.$queryRaw<{ numero: number }[]>(Prisma.sql`
    UPDATE usuario SET
      tentativas_falhas = CASE WHEN ${janelaNova} THEN 1 ELSE tentativas_falhas + 1 END,
      primeira_falha_em = CASE WHEN ${janelaNova} THEN ${agora}::timestamptz ELSE primeira_falha_em END,
      bloqueado_ate = CASE
        WHEN (CASE WHEN ${janelaNova} THEN 1 ELSE tentativas_falhas + 1 END) >= ${regras.tentativas}::int
        THEN ${agora}::timestamptz + make_interval(mins => ${regras.pausaMin}::int)
        ELSE NULL END
    WHERE id = ${usuarioId}::uuid
      AND (bloqueado_ate IS NULL OR bloqueado_ate <= ${agora}::timestamptz)
    RETURNING tentativas_falhas AS numero`);
  const linha = linhas[0];
  return linha ? { bloqueada: false, numero: linha.numero } : BLOQUEADA;
}

/** Reserva uma tentativa de e-mail que não existe (ou que não tem senha). */
export async function reservarTentativaDesconhecida(
  cliente: Cliente,
  { chave, agora, regras }: { chave: string; agora: Date; regras: RegrasDoBloqueio },
): Promise<Reserva> {
  const linhas = await cliente.$queryRaw<{ numero: number }[]>(Prisma.sql`
    INSERT INTO tentativa_desconhecida AS t (chave, falhas, primeira_falha_em, bloqueado_ate)
    VALUES (${chave}, 1, ${agora}::timestamptz, NULL)
    ON CONFLICT (chave) DO UPDATE SET
      falhas = CASE
        WHEN t.primeira_falha_em <= ${agora}::timestamptz - make_interval(mins => ${regras.janelaMin}::int)
          OR t.bloqueado_ate IS NOT NULL THEN 1 ELSE t.falhas + 1 END,
      primeira_falha_em = CASE
        WHEN t.primeira_falha_em <= ${agora}::timestamptz - make_interval(mins => ${regras.janelaMin}::int)
          OR t.bloqueado_ate IS NOT NULL THEN ${agora}::timestamptz ELSE t.primeira_falha_em END,
      bloqueado_ate = CASE
        WHEN (CASE
          WHEN t.primeira_falha_em <= ${agora}::timestamptz - make_interval(mins => ${regras.janelaMin}::int)
            OR t.bloqueado_ate IS NOT NULL THEN 1 ELSE t.falhas + 1 END) >= ${regras.tentativas}::int
        THEN ${agora}::timestamptz + make_interval(mins => ${regras.pausaMin}::int)
        ELSE NULL END
    WHERE t.bloqueado_ate IS NULL OR t.bloqueado_ate <= ${agora}::timestamptz
    RETURNING falhas AS numero`);
  const linha = linhas[0];
  return linha ? { bloqueada: false, numero: linha.numero } : BLOQUEADA;
}

/**
 * Devolve a tentativa reservada quando o hash nem chegou a rodar (fila cheia, 503): isso não é senha
 * errada e não pode bloquear ninguém. Só desfaz o bloqueio se foi a PRÓPRIA reserva que bloqueou
 * (`eraBloqueio`): senão desfaria o bloqueio gravado por uma tentativa concorrente.
 */
export async function devolverTentativaDoUsuario(
  cliente: Cliente,
  { usuarioId, eraBloqueio }: { usuarioId: string; tentativas: number; eraBloqueio: boolean },
): Promise<void> {
  await cliente.$executeRaw(Prisma.sql`
    UPDATE usuario SET
      bloqueado_ate = CASE WHEN ${eraBloqueio}::boolean THEN NULL ELSE bloqueado_ate END,
      tentativas_falhas = GREATEST(tentativas_falhas - 1, 0)
    WHERE id = ${usuarioId}::uuid`);
}

/**
 * O mesmo para e-mail que não existe: desconta a falha e, se a linha voltou a zero e não está bloqueada,
 * apaga a linha (um 503 não pode deixar rastro nem fazer a tabela crescer). A ordem é UPDATE e depois
 * DELETE para duas devoluções ao mesmo tempo não deixarem a linha para trás.
 */
export async function devolverTentativaDesconhecida(
  cliente: Cliente,
  { chave, eraBloqueio }: { chave: string; tentativas: number; eraBloqueio: boolean },
): Promise<void> {
  await cliente.$executeRaw(Prisma.sql`
    UPDATE tentativa_desconhecida SET
      bloqueado_ate = CASE WHEN ${eraBloqueio}::boolean THEN NULL ELSE bloqueado_ate END,
      falhas = GREATEST(falhas - 1, 0)
    WHERE chave = ${chave}`);
  await cliente.$executeRaw(Prisma.sql`
    DELETE FROM tentativa_desconhecida WHERE chave = ${chave} AND falhas = 0 AND bloqueado_ate IS NULL`);
}

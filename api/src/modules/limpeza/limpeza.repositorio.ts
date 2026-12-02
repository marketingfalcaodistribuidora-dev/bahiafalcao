// Acesso a dados da limpeza periódica (spec 002, T015; plano §3). Só SQL: quem decide quando parar é o
// `limpeza.ts`. Cada função apaga UM lote pela chave primária e devolve quantas linhas saíram.
//
// O lote é escolhido numa CTE materializada com `FOR UPDATE SKIP LOCKED`: a linha que outra transação está
// usando fica para a próxima vez (a limpeza não espera trava, então não entra em deadlock com desativar nem
// excluir), e a condição é reavaliada na versão travada. Sem isso, o DELETE que esperasse uma renovação
// apagaria a linha recém-renovada, porque o `IN (SELECT ...)` não é recalculado depois da espera.
import { Prisma, type PrismaClient } from "../../generated/prisma/client.js";

interface Lote {
  agora: Date;
  limite: number;
}

/** Contador fora da janela e sem pausa em vigor: a próxima falha recomeçaria do zero de qualquer jeito. */
export function apagarTentativasVencidas(
  cliente: PrismaClient,
  { agora, limite, janelaMin }: Lote & { janelaMin: number },
): Promise<number> {
  return cliente.$executeRaw(Prisma.sql`
    WITH lote AS MATERIALIZED (
      SELECT chave FROM tentativa_desconhecida
      WHERE primeira_falha_em <= ${agora}::timestamptz - make_interval(mins => ${janelaMin}::int)
        AND (bloqueado_ate IS NULL OR bloqueado_ate <= ${agora}::timestamptz)
      LIMIT ${limite}::int
      FOR UPDATE SKIP LOCKED
    )
    DELETE FROM tentativa_desconhecida WHERE chave IN (SELECT chave FROM lote)`);
}

export function apagarSessoesVencidas(cliente: PrismaClient, { agora, limite }: Lote): Promise<number> {
  return cliente.$executeRaw(Prisma.sql`
    WITH lote AS MATERIALIZED (
      SELECT id FROM sessao WHERE expira_em <= ${agora}::timestamptz
      LIMIT ${limite}::int
      FOR UPDATE SKIP LOCKED
    )
    DELETE FROM sessao WHERE id IN (SELECT id FROM lote)`);
}

/**
 * Links vencidos, menos os da última hora: com uma validade menor que 1 h, o link já venceu mas ainda conta
 * no limite de pedidos por hora (CA5.2, `contarPedidosNaUltimaHora`).
 */
export function apagarTokensVencidos(cliente: PrismaClient, { agora, limite }: Lote): Promise<number> {
  return cliente.$executeRaw(Prisma.sql`
    WITH lote AS MATERIALIZED (
      SELECT id FROM token
      WHERE expira_em <= ${agora}::timestamptz AND criado_em <= ${agora}::timestamptz - interval '1 hour'
      LIMIT ${limite}::int
      FOR UPDATE SKIP LOCKED
    )
    DELETE FROM token WHERE id IN (SELECT id FROM lote)`);
}

/** Registros com mais de 12 meses (RN25, D22). */
export function apagarAtividadesAntigas(cliente: PrismaClient, { agora, limite }: Lote): Promise<number> {
  return cliente.$executeRaw(Prisma.sql`
    WITH lote AS MATERIALIZED (
      SELECT id FROM atividade WHERE criado_em < ${agora}::timestamptz - interval '12 months'
      LIMIT ${limite}::int
      FOR UPDATE SKIP LOCKED
    )
    DELETE FROM atividade WHERE id IN (SELECT id FROM lote)`);
}

/** Estimativa do catálogo, nunca `count(*)`. É a do último ANALYZE ou VACUUM (-1 se nunca houve). */
export async function estimarTentativas(cliente: PrismaClient): Promise<number> {
  const [linha] = await cliente.$queryRaw<{ estimativa: number }[]>(Prisma.sql`
    SELECT reltuples::float8 AS estimativa FROM pg_class WHERE oid = 'tentativa_desconhecida'::regclass`);
  return linha?.estimativa ?? 0;
}

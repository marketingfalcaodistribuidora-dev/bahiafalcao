// Acesso a dados da gestão de usuários (spec 002, T011). Só Prisma e SQL, sem regra: quem decide o que é
// permitido é o `servico.ts`. Tudo que grava recebe uma TRANSAÇÃO. Ordem de travas do plano, sempre a
// mesma: administradores OU envios de quem age (`pg_advisory_xact_lock`; nunca as duas, nunca duas de envios)
// → linha do usuário → linhas de `token` e `sessao`.
import { Prisma, type PrismaClient } from "../../generated/prisma/client.js";

type Cliente = PrismaClient | Prisma.TransactionClient;
type Transacao = Prisma.TransactionClient;

export type SituacaoDaLista = "convite_pendente" | "convite_expirado" | "ativo" | "bloqueado" | "desativado";
export const SITUACOES_DA_LISTA: readonly SituacaoDaLista[] = [
  "convite_pendente",
  "convite_expirado",
  "ativo",
  "bloqueado",
  "desativado",
];

export interface UsuarioDaLista {
  id: string;
  nome: string;
  email: string;
  papel: "admin" | "editor";
  situacao: SituacaoDaLista;
  ultimoAcesso: Date | null;
  criadoEm: Date;
}

export interface LinhaDoUsuario {
  id: string;
  nome: string | null;
  email: string | null;
  papel: "admin" | "editor";
  situacao: "convidado" | "ativo" | "desativado" | "excluido";
  bloqueadoAte: Date | null;
  ultimoAcesso: Date | null;
  criadoEm: Date;
}

/**
 * Trava de transação do conjunto de administradores: pedida ANTES de qualquer trava de linha em tudo que o
 * muda (desativar, excluir, rebaixar). Dois pedidos se enfileiram e o segundo vê o resultado do primeiro.
 */
export async function travarAdministradores(tx: Transacao): Promise<void> {
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(1, 0)`);
}

/** Trava por pessoa que dispara e-mails: contar e inserir ficam exatos mesmo com pedidos ao mesmo tempo. */
export async function travarEnviosDe(tx: Transacao, usuarioId: string): Promise<void> {
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(2, hashtext(${usuarioId}))`);
}

/**
 * Quantos e-mails esta pessoa disparou desde `desde` (convites, reenvios, trocas de e-mail e links de senha
 * enviados ao desbloquear).
 */
export async function contarEnviosDe(
  cliente: Cliente,
  { usuarioId, desde }: { usuarioId: string; desde: Date },
): Promise<number> {
  return cliente.atividade.count({
    where: {
      usuarioId,
      criadoEm: { gt: desde },
      acao: { in: ["convite_enviado", "convite_reenviado", "troca_email_pedida", "link_de_senha_enviado"] },
    },
  });
}

/** A linha da pessoa, travada até o fim da transação (`FOR NO KEY UPDATE`). Excluída conta como inexistente. */
export async function travarParaAcao(tx: Transacao, id: string): Promise<LinhaDoUsuario | null> {
  const linhas = await tx.$queryRaw<LinhaDoUsuario[]>(Prisma.sql`
    SELECT id, nome, email, papel, situacao, bloqueado_ate AS "bloqueadoAte",
           ultimo_acesso AS "ultimoAcesso", criado_em AS "criadoEm"
    FROM usuario WHERE id = ${id}::uuid AND situacao <> 'excluido' FOR NO KEY UPDATE`);
  return linhas[0] ?? null;
}

/** A pessoa que faz a ação, sem travar (todo o que a muda corre sob a trava dos administradores). */
export async function lerQuemAge(tx: Transacao, id: string): Promise<LinhaDoUsuario | null> {
  const linhas = await tx.$queryRaw<LinhaDoUsuario[]>(Prisma.sql`
    SELECT id, nome, email, papel, situacao, bloqueado_ate AS "bloqueadoAte",
           ultimo_acesso AS "ultimoAcesso", criado_em AS "criadoEm"
    FROM usuario WHERE id = ${id}::uuid`);
  return linhas[0] ?? null;
}

/** Quantos Administradores ativos existem, sem contar `exceto`. */
export async function contarOutrosAdministradoresAtivos(tx: Transacao, exceto: string): Promise<number> {
  const [linha] = await tx.$queryRaw<{ total: number }[]>(Prisma.sql`
    SELECT count(*)::int AS total FROM usuario
    WHERE papel = 'admin' AND situacao = 'ativo' AND id <> ${exceto}::uuid`);
  return linha?.total ?? 0;
}

export function inserirConvidado(
  tx: Transacao,
  dados: { nome: string; email: string; papel: "admin" | "editor"; convidadoPor: string | null; agora: Date },
): Promise<{ id: string; criadoEm: Date }> {
  return tx.usuario.create({
    data: {
      nome: dados.nome,
      email: dados.email,
      papel: dados.papel,
      situacao: "convidado",
      senhaHash: null,
      convidadoPor: dados.convidadoPor,
      criadoEm: dados.agora,
    },
    select: { id: true, criadoEm: true },
  });
}

/** Alguém (inclusive convidado ou desativado) já tem este e-mail? */
export async function emailEmUso(tx: Transacao, email: string): Promise<boolean> {
  return (await tx.usuario.count({ where: { email } })) > 0;
}

export async function atualizarNomeEPapel(
  tx: Transacao,
  { id, nome, papel }: { id: string; nome?: string; papel?: "admin" | "editor" },
): Promise<void> {
  await tx.usuario.update({
    where: { id },
    data: { ...(nome !== undefined && { nome }), ...(papel && { papel }) },
    select: { id: true },
  });
}

export async function atualizarSituacao(
  tx: Transacao,
  { id, situacao }: { id: string; situacao: "ativo" | "desativado" },
): Promise<void> {
  await tx.usuario.update({
    where: { id },
    data: { situacao, tentativasFalhas: 0, primeiraFalhaEm: null, bloqueadoAte: null },
    select: { id: true },
  });
}

export async function zerarBloqueio(tx: Transacao, id: string): Promise<void> {
  await tx.usuario.update({
    where: { id },
    data: { tentativasFalhas: 0, primeiraFalhaEm: null, bloqueadoAte: null },
    select: { id: true },
  });
}

/** Exclusão (LGPD): some nome, e-mail e hash da senha; o `id` fica para o histórico dizer "Usuário excluído". */
export async function marcarComoExcluido(tx: Transacao, { id, agora }: { id: string; agora: Date }): Promise<void> {
  await tx.usuario.update({
    where: { id },
    data: {
      situacao: "excluido",
      nome: null,
      email: null,
      senhaHash: null,
      excluidoEm: agora,
      tentativasFalhas: 0,
      primeiraFalhaEm: null,
      bloqueadoAte: null,
    },
    select: { id: true },
  });
}

/** Tem convite ainda válido? Sem isso, quem foi convidado e não aceitou aparece como "convite expirado". */
export async function temConviteVigente(
  cliente: Cliente,
  { id, agora }: { id: string; agora: Date },
): Promise<boolean> {
  const [linha] = await cliente.$queryRaw<{ vigente: boolean }[]>(Prisma.sql`
    SELECT EXISTS (
      SELECT 1 FROM token WHERE usuario_id = ${id}::uuid AND tipo = 'convite'
        AND usado_em IS NULL AND invalidado_em IS NULL AND expira_em > ${agora}::timestamptz
    ) AS vigente`);
  return linha?.vigente ?? false;
}

/**
 * Uma página da lista, sem excluídos, em ordem estável. A situação mostrada é DERIVADA (convite pendente ou
 * expirado, ativo, bloqueado, desativado) e o total sai na mesma consulta (`count(*) OVER()`).
 */
export async function listarPagina(
  cliente: Cliente,
  {
    agora,
    limite,
    deslocamento,
    situacao,
  }: { agora: Date; limite: number; deslocamento: number; situacao: SituacaoDaLista | undefined },
): Promise<{ itens: UsuarioDaLista[]; total: number }> {
  const linhas = await cliente.$queryRaw<(UsuarioDaLista & { total: number })[]>(Prisma.sql`
    WITH base AS (
      SELECT u.id, u.nome, u.email, u.papel, u.ultimo_acesso AS "ultimoAcesso", u.criado_em AS "criadoEm",
        CASE
          WHEN u.situacao = 'convidado' AND EXISTS (
            SELECT 1 FROM token t WHERE t.usuario_id = u.id AND t.tipo = 'convite'
              AND t.usado_em IS NULL AND t.invalidado_em IS NULL AND t.expira_em > ${agora}::timestamptz
          ) THEN 'convite_pendente'
          WHEN u.situacao = 'convidado' THEN 'convite_expirado'
          WHEN u.situacao = 'ativo' AND u.bloqueado_ate IS NOT NULL AND u.bloqueado_ate > ${agora}::timestamptz
            THEN 'bloqueado'
          WHEN u.situacao = 'ativo' THEN 'ativo'
          ELSE 'desativado'
        END AS situacao
      FROM usuario u
      WHERE u.situacao <> 'excluido'
    )
    SELECT *, count(*) OVER()::int AS total FROM base
    WHERE ${situacao ?? null}::text IS NULL OR situacao = ${situacao ?? null}::text
    ORDER BY "criadoEm", id
    LIMIT ${limite} OFFSET ${deslocamento}`);
  const total = linhas[0]?.total;
  if (total !== undefined) {
    const itens = linhas.map((linha) => ({
      id: linha.id,
      nome: linha.nome,
      email: linha.email,
      papel: linha.papel,
      situacao: linha.situacao,
      ultimoAcesso: linha.ultimoAcesso,
      criadoEm: linha.criadoEm,
    }));
    return { itens, total };
  }

  // Página além do fim: nenhuma linha traz o total, então se conta à parte.
  const [contagem] = await cliente.$queryRaw<{ total: number }[]>(Prisma.sql`
    SELECT count(*)::int AS total FROM (
      SELECT CASE
          WHEN u.situacao = 'convidado' AND EXISTS (
            SELECT 1 FROM token t WHERE t.usuario_id = u.id AND t.tipo = 'convite'
              AND t.usado_em IS NULL AND t.invalidado_em IS NULL AND t.expira_em > ${agora}::timestamptz
          ) THEN 'convite_pendente'
          WHEN u.situacao = 'convidado' THEN 'convite_expirado'
          WHEN u.situacao = 'ativo' AND u.bloqueado_ate IS NOT NULL AND u.bloqueado_ate > ${agora}::timestamptz
            THEN 'bloqueado'
          WHEN u.situacao = 'ativo' THEN 'ativo'
          ELSE 'desativado'
        END AS situacao
      FROM usuario u WHERE u.situacao <> 'excluido'
    ) x WHERE ${situacao ?? null}::text IS NULL OR situacao = ${situacao ?? null}::text`);
  return { itens: [], total: contagem?.total ?? 0 };
}

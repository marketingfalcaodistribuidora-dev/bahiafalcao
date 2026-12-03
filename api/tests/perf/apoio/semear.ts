// Dados fictícios da medição (spec 002, T016): pessoas, sessões, links, atividades e contadores em volume, direto
// pelo SQL (em lote, com unnest), e o pg_stat_statements para contar e somar as consultas. Nada aqui é dado real:
// e-mails em exemplo.com, IPs de documentação e tokens aleatórios.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import pg from "pg";

export const SENHA_DA_MEDICAO = "Cavalo-Azul-7Lua";

const DIA_MS = 24 * 60 * 60 * 1000;
const hashDoToken = (token: string) => createHash("sha256").update(token).digest("hex");

export interface Pessoa {
  id: string;
  email: string;
  papel: "admin" | "editor";
}

/** `quantidade` pessoas ativas com a mesma senha; as `administradores` primeiras são Administradores. */
export async function semearPessoas(
  cliente: pg.Client,
  {
    quantidade,
    administradores,
    senhaHash,
    prefixo = "pessoa",
  }: {
    quantidade: number;
    administradores: number;
    senhaHash: string;
    prefixo?: string;
  },
): Promise<Pessoa[]> {
  const pessoas: Pessoa[] = Array.from({ length: quantidade }, (_, i) => ({
    id: randomUUID(),
    email: `${prefixo}${String(i)}@exemplo.com`,
    papel: i < administradores ? "admin" : "editor",
  }));
  await cliente.query(
    `INSERT INTO usuario (id, nome, email, senha_hash, papel, situacao, criado_em)
     SELECT id, 'Pessoa ' || n, email, $4, papel::papel, 'ativo', now() - (n || ' minutes')::interval
     FROM unnest($1::uuid[], $2::text[], $3::text[]) WITH ORDINALITY AS t(id, email, papel, n)`,
    [pessoas.map((p) => p.id), pessoas.map((p) => p.email), pessoas.map((p) => p.papel), senhaHash],
  );
  return pessoas;
}

/**
 * `quantidade` sessões espalhadas entre as pessoas, válidas por 8 h a partir de agora. Devolve os tokens das
 * `conhecidas` primeiras (o resto só ocupa o índice), e cada uma é de uma pessoa diferente, na ordem de `pessoas`.
 */
export async function semearSessoes(
  cliente: pg.Client,
  {
    quantidade,
    pessoas,
    conhecidas,
    vencidas = 0,
  }: {
    quantidade: number;
    pessoas: Pessoa[];
    conhecidas: number;
    /** Quantas das sessões já venceram (para a limpeza). */
    vencidas?: number;
  },
): Promise<string[]> {
  const tokens = Array.from({ length: quantidade }, () => randomBytes(32).toString("base64url"));
  const donos = tokens.map((_, i) => pessoas[i % pessoas.length]?.id ?? "");
  const agora = Date.now();
  const expira = tokens.map((_, i) => new Date(i < quantidade - vencidas ? agora + 8 * 3600_000 : agora - 3600_000));
  await cliente.query(
    `INSERT INTO sessao (usuario_id, token_hash, criada_em, ultimo_uso, expira_em, limite_em, lembrar, navegador, sistema, ip)
     SELECT dono, hash, expira - interval '9 hours', expira - interval '9 hours', expira, expira + interval '80 days',
            false, 'Chrome', 'Windows', '198.51.100.7'
     FROM unnest($1::uuid[], $2::text[], $3::timestamptz[]) AS t(dono, hash, expira)`,
    [donos, tokens.map(hashDoToken), expira],
  );
  return tokens.slice(0, conhecidas);
}

/**
 * `quantidade` links espalhados entre as pessoas e os três tipos. `vencidos` deles venceram há mais de um dia; os
 * outros valem por uma hora. Devolve os tokens (para consultar e consumir).
 */
export async function semearLinks(
  cliente: pg.Client,
  { quantidade, pessoas, vencidos = 0 }: { quantidade: number; pessoas: Pessoa[]; vencidos?: number },
): Promise<{ token: string; usuarioId: string; tipo: string }[]> {
  const tipos = ["convite", "redefinir_senha", "trocar_email"] as const;
  const agora = Date.now();
  const links = Array.from({ length: quantidade }, (_, i) => ({
    token: randomBytes(32).toString("base64url"),
    usuarioId: pessoas[i % pessoas.length]?.id ?? "",
    // Convite fica usado e troca de e-mail fica invalidada (só pode haver uma pendente por pessoa); um em cada cinco
    // links de redefinição ainda vale (os outros foram invalidados).
    tipo: tipos[i % tipos.length] ?? "redefinir_senha",
    criadoEm: new Date(i < vencidos ? agora - 3 * DIA_MS : agora - 60_000),
    vencido: i < vencidos,
  }));
  await cliente.query(
    `INSERT INTO token (usuario_id, tipo, hash, criado_em, expira_em, usado_em, invalidado_em, email_novo)
     SELECT dono, tipo::tipo_de_token, hash, criado, criado + interval '1 hour',
            CASE WHEN tipo = 'convite' THEN criado END,
            CASE WHEN tipo = 'trocar_email' OR (tipo = 'redefinir_senha' AND (vencido OR n % 5 <> 0)) THEN criado END,
            CASE WHEN tipo = 'trocar_email' THEN 'novo' || n || '@exemplo.com' END
     FROM unnest($1::uuid[], $2::text[], $3::text[], $4::timestamptz[], $5::boolean[]) WITH ORDINALITY
       AS t(dono, tipo, hash, criado, vencido, n)`,
    [
      links.map((l) => l.usuarioId),
      links.map((l) => l.tipo),
      links.map((l) => hashDoToken(l.token)),
      links.map((l) => l.criadoEm),
      links.map((l) => l.vencido),
    ],
  );
  return links;
}

/** `quantidade` atividades das pessoas; `antigas` delas com mais de 12 meses. Feito no próprio banco. */
export async function semearAtividades(
  cliente: pg.Client,
  { quantidade, antigas = 0, pessoas }: { quantidade: number; antigas?: number; pessoas: Pessoa[] },
): Promise<void> {
  await cliente.query(
    `INSERT INTO atividade (usuario_id, acao, ip, criado_em)
     SELECT ($1::uuid[])[1 + n % array_length($1::uuid[], 1)],
            (ARRAY['login', 'login_falha', 'convite_enviado', 'usuario_editado', 'nome_alterado'])[1 + n % 5],
            '198.51.100.7',
            CASE WHEN n <= $3 THEN now() - interval '13 months' - (n || ' seconds')::interval
                 ELSE now() - ((n % 300) || ' days')::interval END
     FROM generate_series(1, $2::int) AS n`,
    [pessoas.map((p) => p.id), quantidade, antigas],
  );
}

/** `quantidade` contadores de e-mail desconhecido; `vencidos` deles fora da janela de 15 min e sem pausa. */
export async function semearTentativas(
  cliente: pg.Client,
  { quantidade, vencidos }: { quantidade: number; vencidos: number },
): Promise<void> {
  await cliente.query(
    `INSERT INTO tentativa_desconhecida (chave, falhas, primeira_falha_em, bloqueado_ate)
     SELECT md5('chave' || n), 1,
            CASE WHEN n <= $2 THEN now() - interval '1 hour' ELSE now() END, NULL
     FROM generate_series(1, $1::int) AS n`,
    [quantidade, vencidos],
  );
}

export async function analisar(cliente: pg.Client): Promise<void> {
  await cliente.query("VACUUM ANALYZE usuario, sessao, token, atividade, tentativa_desconhecida");
}

export async function zerarEstatisticas(cliente: pg.Client): Promise<void> {
  await cliente.query("SELECT medicao.pg_stat_statements_reset()");
}

export interface Comando {
  consulta: string;
  chamadas: number;
  mediaMs: number;
}

/** O que a API mandou ao banco desde o último zerar (sem as consultas da própria medição). */
export async function lerEstatisticas(cliente: pg.Client): Promise<Comando[]> {
  const { rows } = await cliente.query<{ consulta: string; chamadas: string; media: number }>(
    `SELECT query AS consulta, calls AS chamadas, mean_exec_time AS media FROM medicao.pg_stat_statements
     WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
       AND query NOT ILIKE '%pg_stat%' AND query NOT ILIKE '%pg_class%' AND query NOT ILIKE 'EXPLAIN%'
       AND query NOT ILIKE 'PREPARE%' AND query NOT ILIKE 'DEALLOCATE%'
     ORDER BY calls DESC`,
  );
  return rows.map((linha) => ({
    consulta: linha.consulta.replace(/\s+/g, " ").slice(0, 1000),
    chamadas: Number(linha.chamadas),
    mediaMs: Math.round(linha.media * 1000) / 1000,
  }));
}

/** Atualizações HOT (sem tocar nos índices) de uma tabela, desde o início do banco. */
export async function lerHot(cliente: pg.Client, tabela: string): Promise<{ atualizacoes: number; hot: number }> {
  const { rows } = await cliente.query<{ upd: string; hot: string }>(
    "SELECT n_tup_upd AS upd, n_tup_hot_upd AS hot FROM pg_stat_user_tables WHERE relname = $1",
    [tabela],
  );
  return { atualizacoes: Number(rows[0]?.upd ?? 0), hot: Number(rows[0]?.hot ?? 0) };
}

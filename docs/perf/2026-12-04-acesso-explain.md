# Planos das consultas de acesso (spec 002, T016), 04/12/2026

`EXPLAIN (ANALYZE, BUFFERS)` gravados pelo `auto_explain` com o SQL **exato** que a API manda: as funções reais dos repositórios rodam contra o PostgreSQL de medição (`api/tests/perf/explain.perf.ts`), e a limpeza real roda em `limpeza.perf.ts`. Ambiente e método em [README.md](README.md) e [2026-12-04-acesso.md](2026-12-04-acesso.md). Cada função rodou **3 vezes**; o tempo de execução no banco das três está na linha de cada seção, e o plano mostrado é o da segunda vez. Valores trocados por marcadores: `<hash>`, `<uuid>`, `<email>` (fictícios, de `exemplo.com`) e `<agora>`.

**Volumes** (contagem de linhas; `VACUUM ANALYZE` antes):

| Volume | `usuario` | `sessao` | `token` | `atividade` |
|---|---|---|---|---|
| grande (o do review-gate C) | 110 (100 ativas e 10 convidadas com convite válido) | 50.000 | 50.010 (49.000 vencidos há 3 dias) | 505.000 (5.000 com mais de 12 meses) |
| 5.000 pessoas (só a autenticação) | 5.010 | 51.000 | 50.013 | 505.000 |
| depois da limpeza | 110 | 50.000 | 1.013 (só os da última hora) | 500.000 |

## O que os planos dizem

| Consulta | Plano | Tempo no banco | Decisão |
|---|---|---|---|
| Autenticação (`buscarValidaComPessoa`) | `Nested Loop`: `Index Scan` em `sessao_token_hash_key` + `usuario_pkey`, 6 buffers | 0,03 a 0,10 ms, também sob carga e com 5.010 pessoas | Nada a fazer. O `Hash Join` com `Seq Scan` em `usuario` visto no review-gate B não aparece com as estatísticas em dia |
| `consultarLink` (agora com a pessoa, numa consulta) | `Nested Loop`: `token_hash_key` + `usuario_pkey` | 0,03 a 0,06 ms | Nada a fazer |
| `consumirToken` (`UPDATE` pelo hash com `EXISTS`) | `Nested Loop` pelos mesmos índices | 0,02 a 0,16 ms | Nada a fazer |
| `contarPedidosNaUltimaHora` | `Index Only Scan` em `token(usuario_id, tipo, criado_em)` | 0,02 a 0,04 ms | Nada a fazer |
| `listarPagina` sem filtro | `Seq Scan` em `usuario` (110 linhas, 2 buffers) + `WindowAgg` + `top-N heapsort`; o `EXISTS` do convite só roda para convidados, pelo índice de `token` | 0,09 a 0,14 ms | Nada a fazer. Na primeira página (sem convidados) o subplano de `token` por `tipo = 'convite'` aparece no plano, mas não executa (`never executed`); uma página sem filtro **com** convidados não foi medida (com filtro, o `EXISTS` roda pelo índice de `token` por pessoa) |
| `listarPagina` com filtro | O `CASE` com `EXISTS` roda duas vezes (no filtro e na saída), 10 vezes cada, pelo índice de `token` | 0,10 a 0,21 ms | Nada a fazer: `WITH base AS MATERIALIZED` ou `LEFT JOIN LATERAL` economizariam microssegundos |
| `contarEnviosDe` | `Index Scan` em `atividade(criado_em)` e filtro por pessoa e ação: 1.667 linhas da última hora lidas para achar as da pessoa | 0,9 a 3,2 ms (o volume tem ~1.700 atividades por hora, de todos) | Nada agora. Entra na tabela de índices do plano; `atividade(usuario_id, criado_em)` só se a Fase 3 gravar uma atividade por produto (milhares por hora) |
| Trabalho do "esqueci" (ler, travar, contar, invalidar, emitir) | `usuario_email_key`, `usuario_pkey`, `Index Only Scan` e `Bitmap` em `token(usuario_id, tipo, …)` | 5 comandos, 0,3 a 0,8 ms no total | Nada a fazer |
| `invalidarTokensDoUsuario` | `Bitmap Index Scan` em `token(usuario_id, …)` | 0,43 a 0,49 ms com 500 links da pessoa; 0,04 a 0,08 ms depois da limpeza | **Sem o índice parcial** `token(usuario_id, tipo) WHERE usado_em IS NULL AND invalidado_em IS NULL`: com a limpeza de hora em hora, a pessoa tem poucos links |
| `DELETE` da limpeza (4 tabelas) | O lote (CTE materializada com `FOR UPDATE SKIP LOCKED`) sai de `sessao` e `token` por `Seq Scan` que para nas 5.000 primeiras vencidas, e de `tentativa_desconhecida` e `atividade` pelos índices de data. O `DELETE` acha as linhas do lote pela chave primária em `sessao` e `token` (`Nested Loop`), mas em `tentativa_desconhecida` e `atividade` o planejador escolhe `Hash Semi Join` com `Seq Scan` da tabela inteira (200 mil linhas, ~10 ms) **a cada lote** | 1 a 35 ms por lote; o último (que não acha nada) varre a tabela em 1 a 12 ms | **Sem índice em `expira_em`** e sem trocar a forma do `DELETE` agora: cada lote fica muito abaixo de 1 s. Mas o custo por lote de `atividade` cresce com a tabela (12 meses de histórico): se ela passar de alguns milhões de linhas, rever (`DELETE … USING lote` com a chave, ou `ctid`) |

**Observação (sem mudança nesta tarefa):** o `INSERT` do link (`criarToken`, `tx.token.create` sem `select`) devolve a linha inteira no `RETURNING`, com o hash e o e-mail novo. Não sai da API, mas é o mesmo caso dos `update` corrigidos na T016; fica para a T017.

## Funções dos repositórios

### autenticacao (buscarValidaComPessoa) — grande

Tempo no banco (ms), por comando, nas 3 vezes: 0.045 | 0.028 | 0.051

```
  Query Text: SELECT s.id, s.lembrar, s.expira_em AS "expiraEm", s.limite_em AS "limiteEm", u.id AS "usuarioId", u.nome, u.email, u.papel FROM sessao s JOIN usuario u ON u.id = s.usuario_id WHERE s.token_hash = $1 AND s.expira_em > $2::timestamptz AND u.situacao = 'ativo'::situacao LIMIT 1
  Limit  (cost=0.56..5.04 rows=1 width=84) (actual time=0.023..0.024 rows=1 loops=1)
    Buffers: shared hit=6
    ->  Nested Loop  (cost=0.56..5.04 rows=1 width=84) (actual time=0.022..0.023 rows=1 loops=1)
          Buffers: shared hit=6
          ->  Index Scan using sessao_token_hash_key on sessao s  (cost=0.41..2.64 rows=1 width=49) (actual time=0.016..0.016 rows=1 loops=1)
                Index Cond: (token_hash = '<hash>'::text)
                Filter: (expira_em > '<agora>'::timestamp with time zone)
                Buffers: shared hit=4
          ->  Index Scan using usuario_pkey on usuario u  (cost=0.14..2.36 rows=1 width=51) (actual time=0.005..0.005 rows=1 loops=1)
                Index Cond: (id = s.usuario_id)
                Filter: (situacao = 'ativo'::situacao)
                Buffers: shared hit=2

```

### consultarLink — grande

Tempo no banco (ms), por comando, nas 3 vezes: 0.059 | 0.047 | 0.031

```
  Query Text: SELECT u.id AS "usuarioId", u.nome, u.email, u.papel, u.criado_em AS "criadoEm" FROM token t JOIN usuario u ON u.id = t.usuario_id WHERE t.hash = $1 AND t.tipo = $2::tipo_de_token AND t.usado_em IS NULL AND t.invalidado_em IS NULL AND t.expira_em > $3::timestamptz AND u.situacao = $4::situacao
  Nested Loop  (cost=0.56..5.04 rows=1 width=59) (actual time=0.040..0.042 rows=1 loops=1)
    Buffers: shared hit=6
    ->  Index Scan using token_hash_key on token t  (cost=0.41..2.64 rows=1 width=16) (actual time=0.026..0.027 rows=1 loops=1)
          Index Cond: (hash = '<hash>'::text)
          Filter: ((usado_em IS NULL) AND (invalidado_em IS NULL) AND (expira_em > '<agora>'::timestamp with time zone) AND (tipo = 'redefinir_senha'::tipo_de_token))
          Buffers: shared hit=4
    ->  Index Scan using usuario_pkey on usuario u  (cost=0.14..2.36 rows=1 width=59) (actual time=0.012..0.012 rows=1 loops=1)
          Index Cond: (id = t.usuario_id)
          Filter: (situacao = 'ativo'::situacao)
          Buffers: shared hit=2

```

### consumirToken — grande

Tempo no banco (ms), por comando, nas 3 vezes: 0.155 | 0.084 | 0.077

```
  Query Text: UPDATE token SET usado_em = $1::timestamptz WHERE hash = $2 AND tipo = $3::tipo_de_token AND usado_em IS NULL AND invalidado_em IS NULL AND expira_em > $4::timestamptz AND EXISTS ( SELECT 1 FROM usuario WHERE usuario.id = token.usuario_id AND usuario.situacao = $5::situacao ) RETURNING usuario_id AS "usuarioId", email_novo AS "emailNovo"
  Update on token  (cost=0.56..5.04 rows=1 width=20) (actual time=0.081..0.082 rows=1 loops=1)
    Buffers: shared hit=18
    ->  Nested Loop  (cost=0.56..5.04 rows=1 width=20) (actual time=0.030..0.031 rows=1 loops=1)
          Buffers: shared hit=6
          ->  Index Scan using token_hash_key on token  (cost=0.41..2.64 rows=1 width=22) (actual time=0.024..0.025 rows=1 loops=1)
                Index Cond: (hash = '<hash>'::text)
                Filter: ((usado_em IS NULL) AND (invalidado_em IS NULL) AND (expira_em > '<agora>'::timestamp with time zone) AND (tipo = 'redefinir_senha'::tipo_de_token))
                Buffers: shared hit=4
          ->  Index Scan using usuario_pkey on usuario  (cost=0.14..2.36 rows=1 width=22) (actual time=0.005..0.005 rows=1 loops=1)
                Index Cond: (id = token.usuario_id)
                Filter: (situacao = 'ativo'::situacao)
                Buffers: shared hit=2

```

### contarPedidosNaUltimaHora — grande

Tempo no banco (ms), por comando, nas 3 vezes: 0.027 | 0.024 | 0.026

```
  Query Text: SELECT COUNT(*) AS "_count$_all" FROM (SELECT "public"."token"."id" FROM "public"."token" WHERE ("public"."token"."usuario_id" = $1 AND "public"."token"."tipo" = CAST($2::text AS "public"."tipo_de_token") AND "public"."token"."criado_em" > $3) OFFSET $4) AS "sub"
  Aggregate  (cost=1.50..1.51 rows=1 width=8) (actual time=0.022..0.023 rows=1 loops=1)
    Buffers: shared hit=4
    ->  Index Only Scan using token_usuario_id_tipo_criado_em_idx on token  (cost=0.29..1.46 rows=3 width=16) (actual time=0.019..0.020 rows=3 loops=1)
          Index Cond: ((usuario_id = '<uuid>'::uuid) AND (tipo = ('redefinir_senha'::cstring)::tipo_de_token) AND (criado_em > '<agora>'::timestamp with time zone))
          Heap Fetches: 1
          Buffers: shared hit=4

```

### listarPagina sem filtro — grande

Tempo no banco (ms), por comando, nas 3 vezes: 0.114 | 0.088 | 0.093

```
  Query Text: WITH base AS ( SELECT u.id, u.nome, u.email, u.papel, u.ultimo_acesso AS "ultimoAcesso", u.criado_em AS "criadoEm", CASE WHEN u.situacao = 'convidado' AND EXISTS ( SELECT 1 FROM token t WHERE t.usuario_id = u.id AND t.tipo = 'convite' AND t.usado_em IS NULL AND t.invalidado_em IS NULL AND t.expira_em > $1::timestamptz ) THEN 'convite_pendente' WHEN u.situacao = 'convidado' THEN 'convite_expirado' WHEN u.situacao = 'ativo' AND u.bloqueado_ate IS NOT NULL AND u.bloqueado_ate > $2::timestamptz THEN 'bloqueado' WHEN u.situacao = 'ativo' THEN 'ativo' ELSE 'desativado' END AS situacao FROM usuario u WHERE u.situacao <> 'excluido' ) SELECT *, count(*) OVER()::int AS total FROM base WHERE $3::text IS NULL OR situacao = $4::text ORDER BY "criadoEm", id LIMIT $5 OFFSET $6
  Limit  (cost=8.13..4084.27 rows=25 width=103) (actual time=0.073..0.077 rows=25 loops=1)
    Buffers: shared hit=2
    ->  Result  (cost=8.13..17943.14 rows=110 width=103) (actual time=0.072..0.075 rows=25 loops=1)
          Buffers: shared hit=2
          ->  Sort  (cost=8.13..8.40 rows=110 width=83) (actual time=0.070..0.071 rows=25 loops=1)
                Sort Key: u.criado_em, u.id
                Sort Method: top-N heapsort  Memory: 31kB
                Buffers: shared hit=2
                ->  WindowAgg  (cost=4.71..5.03 rows=110 width=83) (actual time=0.039..0.048 rows=110 loops=1)
                      Buffers: shared hit=2
                      ->  Seq Scan on usuario u  (cost=0.00..3.38 rows=110 width=79) (actual time=0.012..0.021 rows=110 loops=1)
                            Filter: (situacao <> 'excluido'::situacao)
                            Buffers: shared hit=2
          SubPlan 2
            ->  Bitmap Heap Scan on token t  (cost=447.98..1764.28 rows=75 width=16) (never executed)
                  Recheck Cond: (tipo = 'convite'::tipo_de_token)
                  Filter: ((usado_em IS NULL) AND (invalidado_em IS NULL) AND (expira_em > '<agora>'::timestamp with time zone))
                  ->  Bitmap Index Scan on token_usuario_id_tipo_criado_em_idx  (cost=0.00..447.97 rows=16753 width=0) (never executed)
                        Index Cond: (tipo = 'convite'::tipo_de_token)

```

### listarPagina com filtro convite_pendente — grande

Tempo no banco (ms), por comando, nas 3 vezes: 0.102 | 0.11 | 0.098

```
  Query Text: WITH base AS ( SELECT u.id, u.nome, u.email, u.papel, u.ultimo_acesso AS "ultimoAcesso", u.criado_em AS "criadoEm", CASE WHEN u.situacao = 'convidado' AND EXISTS ( SELECT 1 FROM token t WHERE t.usuario_id = u.id AND t.tipo = 'convite' AND t.usado_em IS NULL AND t.invalidado_em IS NULL AND t.expira_em > $1::timestamptz ) THEN 'convite_pendente' WHEN u.situacao = 'convidado' THEN 'convite_expirado' WHEN u.situacao = 'ativo' AND u.bloqueado_ate IS NOT NULL AND u.bloqueado_ate > $2::timestamptz THEN 'bloqueado' WHEN u.situacao = 'ativo' THEN 'ativo' ELSE 'desativado' END AS situacao FROM usuario u WHERE u.situacao <> 'excluido' ) SELECT *, count(*) OVER()::int AS total FROM base WHERE $3::text IS NULL OR situacao = $4::text ORDER BY "criadoEm", id LIMIT $5 OFFSET $6
  Limit  (cost=17937.04..18100.08 rows=1 width=103) (actual time=0.084..0.101 rows=10 loops=1)
    Buffers: shared hit=62
    ->  Result  (cost=17937.04..18100.08 rows=1 width=103) (actual time=0.083..0.099 rows=10 loops=1)
          Buffers: shared hit=62
          ->  Sort  (cost=17937.04..17937.04 rows=1 width=83) (actual time=0.077..0.078 rows=10 loops=1)
                Sort Key: u.criado_em, u.id
                Sort Method: quicksort  Memory: 26kB
                Buffers: shared hit=32
                ->  WindowAgg  (cost=0.00..17937.03 rows=1 width=83) (actual time=0.063..0.066 rows=10 loops=1)
                      Buffers: shared hit=32
                      ->  Seq Scan on usuario u  (cost=0.00..17937.01 rows=1 width=79) (actual time=0.036..0.057 rows=10 loops=1)
                            Filter: ((situacao <> 'excluido'::situacao) AND (CASE WHEN ((situacao = 'convidado'::situacao) AND EXISTS(SubPlan 3)) THEN 'convite_pendente'::text WHEN (situacao = 'convidado'::situacao) THEN 'convite_expirado'::text WHEN ((situacao = 'ativo'::situacao) AND (bloqueado_ate IS NOT NULL) AND (bloqueado_ate > '<agora>'::timestamp with time zone)) THEN 'bloqueado'::text WHEN (situacao = 'ativo'::situacao) THEN 'ativo'::text ELSE 'desativado'::text END = 'convite_pendente'::text))
                            Rows Removed by Filter: 100
                            Buffers: shared hit=32
                            SubPlan 3
                              ->  Bitmap Heap Scan on token t_1  (cost=2.97..163.02 rows=1 width=0) (actual time=0.003..0.003 rows=1 loops=10)
                                    Recheck Cond: ((usuario_id = u.id) AND (tipo = 'convite'::tipo_de_token))
                                    Filter: ((usado_em IS NULL) AND (invalidado_em IS NULL) AND (expira_em > '<agora>'::timestamp with time zone))
                                    Heap Blocks: exact=10
                                    Buffers: shared hit=30
                                    ->  Bitmap Index Scan on token_usuario_id_tipo_criado_em_idx  (cost=0.00..2.97 rows=158 width=0) (actual time=0.002..0.002 rows=1 loops=10)
                                          Index Cond: ((usuario_id = u.id) AND (tipo = 'convite'::tipo_de_token))
                                          Buffers: shared hit=20
          SubPlan 1
            ->  Bitmap Heap Scan on token t  (cost=2.97..163.02 rows=1 width=0) (actual time=0.001..0.002 rows=1 loops=10)
                  Recheck Cond: ((usuario_id = u.id) AND (tipo = 'convite'::tipo_de_token))
                  Filter: ((usado_em IS NULL) AND (invalidado_em IS NULL) AND (expira_em > '<agora>'::timestamp with time zone))
                  Heap Blocks: exact=10
                  Buffers: shared hit=30
                  ->  Bitmap Index Scan on token_usuario_id_tipo_criado_em_idx  (cost=0.00..2.97 rows=158 width=0) (actual time=0.001..0.001 rows=1 loops=10)
                        Index Cond: ((usuario_id = u.id) AND (tipo = 'convite'::tipo_de_token))
                        Buffers: shared hit=20

```

### listarPagina com filtro ativo, página 3 — grande

Tempo no banco (ms), por comando, nas 3 vezes: 0.167 | 0.129 | 0.122

```
  Query Text: WITH base AS ( SELECT u.id, u.nome, u.email, u.papel, u.ultimo_acesso AS "ultimoAcesso", u.criado_em AS "criadoEm", CASE WHEN u.situacao = 'convidado' AND EXISTS ( SELECT 1 FROM token t WHERE t.usuario_id = u.id AND t.tipo = 'convite' AND t.usado_em IS NULL AND t.invalidado_em IS NULL AND t.expira_em > $1::timestamptz ) THEN 'convite_pendente' WHEN u.situacao = 'convidado' THEN 'convite_expirado' WHEN u.situacao = 'ativo' AND u.bloqueado_ate IS NOT NULL AND u.bloqueado_ate > $2::timestamptz THEN 'bloqueado' WHEN u.situacao = 'ativo' THEN 'ativo' ELSE 'desativado' END AS situacao FROM usuario u WHERE u.situacao <> 'excluido' ) SELECT *, count(*) OVER()::int AS total FROM base WHERE $3::text IS NULL OR situacao = $4::text ORDER BY "criadoEm", id LIMIT $5 OFFSET $6
  Limit  (cost=18100.08..18263.13 rows=1 width=103) (actual time=0.112..0.117 rows=25 loops=1)
    Buffers: shared hit=32
    ->  Result  (cost=17937.04..18100.08 rows=1 width=103) (actual time=0.105..0.114 rows=75 loops=1)
          Buffers: shared hit=32
          ->  Sort  (cost=17937.04..17937.04 rows=1 width=83) (actual time=0.104..0.106 rows=75 loops=1)
                Sort Key: u.criado_em, u.id
                Sort Method: quicksort  Memory: 38kB
                Buffers: shared hit=32
                ->  WindowAgg  (cost=0.00..17937.03 rows=1 width=83) (actual time=0.076..0.085 rows=100 loops=1)
                      Buffers: shared hit=32
                      ->  Seq Scan on usuario u  (cost=0.00..17937.01 rows=1 width=79) (actual time=0.011..0.051 rows=100 loops=1)
                            Filter: ((situacao <> 'excluido'::situacao) AND (CASE WHEN ((situacao = 'convidado'::situacao) AND EXISTS(SubPlan 3)) THEN 'convite_pendente'::text WHEN (situacao = 'convidado'::situacao) THEN 'convite_expirado'::text WHEN ((situacao = 'ativo'::situacao) AND (bloqueado_ate IS NOT NULL) AND (bloqueado_ate > '<agora>'::timestamp with time zone)) THEN 'bloqueado'::text WHEN (situacao = 'ativo'::situacao) THEN 'ativo'::text ELSE 'desativado'::text END = 'ativo'::text))
                            Rows Removed by Filter: 10
                            Buffers: shared hit=32
                            SubPlan 3
                              ->  Bitmap Heap Scan on token t_1  (cost=2.97..163.02 rows=1 width=0) (actual time=0.002..0.002 rows=1 loops=10)
                                    Recheck Cond: ((usuario_id = u.id) AND (tipo = 'convite'::tipo_de_token))
                                    Filter: ((usado_em IS NULL) AND (invalidado_em IS NULL) AND (expira_em > '<agora>'::timestamp with time zone))
                                    Heap Blocks: exact=10
                                    Buffers: shared hit=30
                                    ->  Bitmap Index Scan on token_usuario_id_tipo_criado_em_idx  (cost=0.00..2.97 rows=158 width=0) (actual time=0.002..0.002 rows=1 loops=10)
                                          Index Cond: ((usuario_id = u.id) AND (tipo = 'convite'::tipo_de_token))
                                          Buffers: shared hit=20
          SubPlan 1
            ->  Bitmap Heap Scan on token t  (cost=2.97..163.02 rows=1 width=0) (never executed)
                  Recheck Cond: ((usuario_id = u.id) AND (tipo = 'convite'::tipo_de_token))
                  Filter: ((usado_em IS NULL) AND (invalidado_em IS NULL) AND (expira_em > '<agora>'::timestamp with time zone))
                  ->  Bitmap Index Scan on token_usuario_id_tipo_criado_em_idx  (cost=0.00..2.97 rows=158 width=0) (never executed)
                        Index Cond: ((usuario_id = u.id) AND (tipo = 'convite'::tipo_de_token))

```

### contarEnviosDe (sob a trava de envios) — grande

Tempo no banco (ms), por comando, nas 3 vezes: 0.016 + 3.157 | 0.004 + 0.959 | 0.005 + 0.886

```
  Query Text: SELECT pg_advisory_xact_lock(2, hashtext($1))
  Result  (cost=0.00..0.01 rows=1 width=4) (actual time=0.002..0.003 rows=1 loops=1)

  Query Text: SELECT COUNT(*) AS "_count$_all" FROM (SELECT "public"."atividade"."id" FROM "public"."atividade" WHERE ("public"."atividade"."usuario_id" = $1 AND "public"."atividade"."criado_em" > $2 AND "public"."atividade"."acao" IN ($3,$4,$5,$6)) OFFSET $7) AS "sub"
  Aggregate  (cost=149.87..149.88 rows=1 width=8) (actual time=0.957..0.958 rows=1 loops=1)
    Buffers: shared hit=1672
    ->  Index Scan using atividade_criado_em_idx on atividade  (cost=0.42..149.86 rows=1 width=16) (actual time=0.956..0.956 rows=0 loops=1)
          Index Cond: (criado_em > '<agora>'::timestamp with time zone)
          Filter: ((usuario_id = '<uuid>'::uuid) AND (acao = ANY ('{convite_enviado,convite_reenviado,troca_email_pedida,link_de_senha_enviado}'::text[])))
          Rows Removed by Filter: 1667
          Buffers: shared hit=1672

```

### trabalho do esqueci (ler, travar, contar, invalidar e emitir) — grande

Tempo no banco (ms), por comando, nas 3 vezes: 0.02 + 0.021 + 0.026 + 0.435 + 0.242 | 0.03 + 0.037 + 0.027 + 0.32 + 0.125 | 0.042 + 0.032 + 0.022 + 0.199 + 0.162

```
  Query Text: SELECT "public"."usuario"."id", "public"."usuario"."nome", "public"."usuario"."email", "public"."usuario"."papel"::text, "public"."usuario"."situacao"::text, "public"."usuario"."senha_hash", "public"."usuario"."criado_em" FROM "public"."usuario" WHERE ("public"."usuario"."email" = $1 AND 1=1) LIMIT $2 OFFSET $3
  Limit  (cost=0.14..2.37 rows=1 width=121) (actual time=0.024..0.025 rows=1 loops=1)
    Buffers: shared hit=2
    ->  Index Scan using usuario_email_key on usuario  (cost=0.14..2.37 rows=1 width=121) (actual time=0.024..0.024 rows=1 loops=1)
          Index Cond: (email = '<email>'::text)
          Buffers: shared hit=2

  Query Text: SELECT id, situacao FROM usuario WHERE id = $1::uuid FOR NO KEY UPDATE
  LockRows  (cost=0.14..2.37 rows=1 width=26) (actual time=0.033..0.035 rows=1 loops=1)
    Buffers: shared hit=4
    ->  Index Scan using usuario_pkey on usuario  (cost=0.14..2.36 rows=1 width=26) (actual time=0.022..0.022 rows=1 loops=1)
          Index Cond: (id = '<uuid>'::uuid)
          Buffers: shared hit=2

  Query Text: SELECT COUNT(*) AS "_count$_all" FROM (SELECT "public"."token"."id" FROM "public"."token" WHERE ("public"."token"."usuario_id" = $1 AND "public"."token"."tipo" = CAST($2::text AS "public"."tipo_de_token") AND "public"."token"."criado_em" > $3) OFFSET $4) AS "sub"
  Aggregate  (cost=1.50..1.51 rows=1 width=8) (actual time=0.026..0.026 rows=1 loops=1)
    Buffers: shared hit=4
    ->  Index Only Scan using token_usuario_id_tipo_criado_em_idx on token  (cost=0.29..1.46 rows=3 width=16) (actual time=0.023..0.023 rows=3 loops=1)
          Index Cond: ((usuario_id = '<uuid>'::uuid) AND (tipo = ('redefinir_senha'::cstring)::tipo_de_token) AND (criado_em > '<agora>'::timestamp with time zone))
          Heap Fetches: 1
          Buffers: shared hit=4

  Query Text: UPDATE "public"."token" SET "invalidado_em" = $1 WHERE ("public"."token"."usuario_id" = $2 AND "public"."token"."usado_em" IS NULL AND "public"."token"."invalidado_em" IS NULL AND "public"."token"."tipo" IN (CAST($3::text AS "public"."tipo_de_token")))
  Update on token  (cost=3.13..177.43 rows=0 width=0) (actual time=0.319..0.320 rows=0 loops=1)
    Buffers: shared hit=169
    ->  Bitmap Heap Scan on token  (cost=3.13..177.43 rows=39 width=14) (actual time=0.318..0.319 rows=0 loops=1)
          Recheck Cond: ((usuario_id = '<uuid>'::uuid) AND (tipo = ('redefinir_senha'::cstring)::tipo_de_token))
          Filter: ((usado_em IS NULL) AND (invalidado_em IS NULL))
          Rows Removed by Filter: 167
          Heap Blocks: exact=167
          Buffers: shared hit=169
          ->  Bitmap Index Scan on token_usuario_id_tipo_criado_em_idx  (cost=0.00..3.12 rows=173 width=0) (actual time=0.021..0.021 rows=167 loops=1)
                Index Cond: ((usuario_id = '<uuid>'::uuid) AND (tipo = ('redefinir_senha'::cstring)::tipo_de_token))
                Buffers: shared hit=2

  Query Text: INSERT INTO "public"."token" ("usuario_id","tipo","hash","criado_em","expira_em") VALUES ($1,CAST($2::text AS "public"."tipo_de_token"),$3,$4,$5) RETURNING "public"."token"."id", "public"."token"."usuario_id", "public"."token"."tipo"::text, "public"."token"."hash", "public"."token"."criado_em", "public"."token"."expira_em", "public"."token"."usado_em", "public"."token"."invalidado_em", "public"."token"."email_novo"
  Insert on token  (cost=0.00..0.02 rows=1 width=132) (actual time=0.064..0.065 rows=1 loops=1)
    Buffers: shared hit=8
    ->  Result  (cost=0.00..0.02 rows=1 width=132) (actual time=0.015..0.015 rows=1 loops=1)

```

### invalidarTokensDoUsuario (desativar, trocar senha) — grande

Tempo no banco (ms), por comando, nas 3 vezes: 0.492 | 0.426 | 0.464

```
  Query Text: UPDATE "public"."token" SET "invalidado_em" = $1 WHERE ("public"."token"."usuario_id" = $2 AND "public"."token"."usado_em" IS NULL AND "public"."token"."invalidado_em" IS NULL)
  Update on token  (cost=5.28..442.31 rows=0 width=0) (actual time=0.425..0.426 rows=0 loops=1)
    Buffers: shared hit=503
    ->  Bitmap Heap Scan on token  (cost=5.28..442.31 rows=115 width=14) (actual time=0.424..0.425 rows=0 loops=1)
          Recheck Cond: (usuario_id = '<uuid>'::uuid)
          Filter: ((usado_em IS NULL) AND (invalidado_em IS NULL))
          Rows Removed by Filter: 500
          Heap Blocks: exact=500
          Buffers: shared hit=503
          ->  Bitmap Index Scan on token_usuario_id_tipo_criado_em_idx  (cost=0.00..5.25 rows=515 width=0) (actual time=0.085..0.086 rows=500 loops=1)
                Index Cond: (usuario_id = '<uuid>'::uuid)
                Buffers: shared hit=3

```

### autenticacao (buscarValidaComPessoa) — 5000 pessoas

Tempo no banco (ms), por comando, nas 3 vezes: 0.026 | 0.026 | 0.075

```
  Query Text: SELECT s.id, s.lembrar, s.expira_em AS "expiraEm", s.limite_em AS "limiteEm", u.id AS "usuarioId", u.nome, u.email, u.papel FROM sessao s JOIN usuario u ON u.id = s.usuario_id WHERE s.token_hash = $1 AND s.expira_em > $2::timestamptz AND u.situacao = 'ativo'::situacao LIMIT 1
  Limit  (cost=0.70..5.14 rows=1 width=85) (actual time=0.021..0.022 rows=1 loops=1)
    Buffers: shared hit=7
    ->  Nested Loop  (cost=0.70..5.14 rows=1 width=85) (actual time=0.021..0.021 rows=1 loops=1)
          Buffers: shared hit=7
          ->  Index Scan using sessao_token_hash_key on sessao s  (cost=0.41..2.64 rows=1 width=49) (actual time=0.013..0.013 rows=1 loops=1)
                Index Cond: (token_hash = '<hash>'::text)
                Filter: (expira_em > '<agora>'::timestamp with time zone)
                Buffers: shared hit=4
          ->  Index Scan using usuario_pkey on usuario u  (cost=0.28..2.50 rows=1 width=52) (actual time=0.006..0.006 rows=1 loops=1)
                Index Cond: (id = s.usuario_id)
                Filter: (situacao = 'ativo'::situacao)
                Buffers: shared hit=3

```

### autenticacao (buscarValidaComPessoa) — depois da limpeza

Tempo no banco (ms), por comando, nas 3 vezes: 0.105 | 0.077 | 0.05

```
  Query Text: SELECT s.id, s.lembrar, s.expira_em AS "expiraEm", s.limite_em AS "limiteEm", u.id AS "usuarioId", u.nome, u.email, u.papel FROM sessao s JOIN usuario u ON u.id = s.usuario_id WHERE s.token_hash = $1 AND s.expira_em > $2::timestamptz AND u.situacao = 'ativo'::situacao LIMIT 1
  Limit  (cost=0.68..5.17 rows=1 width=84) (actual time=0.062..0.064 rows=1 loops=1)
    Buffers: shared hit=7
    ->  Nested Loop  (cost=0.68..5.17 rows=1 width=84) (actual time=0.060..0.062 rows=1 loops=1)
          Buffers: shared hit=7
          ->  Index Scan using sessao_token_hash_key on sessao s  (cost=0.41..2.64 rows=1 width=49) (actual time=0.036..0.037 rows=1 loops=1)
                Index Cond: (token_hash = '<hash>'::text)
                Filter: (expira_em > '<agora>'::timestamp with time zone)
                Buffers: shared hit=4
          ->  Index Scan using usuario_pkey on usuario u  (cost=0.27..2.49 rows=1 width=51) (actual time=0.019..0.019 rows=1 loops=1)
                Index Cond: (id = s.usuario_id)
                Filter: (situacao = 'ativo'::situacao)
                Buffers: shared hit=3

```

### consultarLink — depois da limpeza

Tempo no banco (ms), por comando, nas 3 vezes: 0.058 | 0.027 | 0.031

```
  Query Text: SELECT u.id AS "usuarioId", u.nome, u.email, u.papel, u.criado_em AS "criadoEm" FROM token t JOIN usuario u ON u.id = t.usuario_id WHERE t.hash = $1 AND t.tipo = $2::tipo_de_token AND t.usado_em IS NULL AND t.invalidado_em IS NULL AND t.expira_em > $3::timestamptz AND u.situacao = $4::situacao
  Nested Loop  (cost=0.67..5.16 rows=1 width=59) (actual time=0.022..0.023 rows=1 loops=1)
    Buffers: shared hit=7
    ->  Index Scan using token_hash_key on token t  (cost=0.40..2.62 rows=1 width=16) (actual time=0.016..0.017 rows=1 loops=1)
          Index Cond: (hash = '<hash>'::text)
          Filter: ((usado_em IS NULL) AND (invalidado_em IS NULL) AND (expira_em > '<agora>'::timestamp with time zone) AND (tipo = 'redefinir_senha'::tipo_de_token))
          Buffers: shared hit=4
    ->  Index Scan using usuario_pkey on usuario u  (cost=0.27..2.49 rows=1 width=59) (actual time=0.004..0.005 rows=1 loops=1)
          Index Cond: (id = t.usuario_id)
          Filter: (situacao = 'ativo'::situacao)
          Buffers: shared hit=3

```

### consumirToken — depois da limpeza

Tempo no banco (ms), por comando, nas 3 vezes: 0.021 | 0.032 | 0.017

```
  Query Text: UPDATE token SET usado_em = $1::timestamptz WHERE hash = $2 AND tipo = $3::tipo_de_token AND usado_em IS NULL AND invalidado_em IS NULL AND expira_em > $4::timestamptz AND EXISTS ( SELECT 1 FROM usuario WHERE usuario.id = token.usuario_id AND usuario.situacao = $5::situacao ) RETURNING usuario_id AS "usuarioId", email_novo AS "emailNovo"
  Update on token  (cost=0.67..5.16 rows=1 width=20) (actual time=0.031..0.031 rows=0 loops=1)
    Buffers: shared hit=4
    ->  Nested Loop  (cost=0.67..5.16 rows=1 width=20) (actual time=0.030..0.031 rows=0 loops=1)
          Buffers: shared hit=4
          ->  Index Scan using token_hash_key on token  (cost=0.40..2.62 rows=1 width=22) (actual time=0.030..0.030 rows=0 loops=1)
                Index Cond: (hash = '<hash>'::text)
                Filter: ((usado_em IS NULL) AND (invalidado_em IS NULL) AND (expira_em > '<agora>'::timestamp with time zone) AND (tipo = 'redefinir_senha'::tipo_de_token))
                Rows Removed by Filter: 1
                Buffers: shared hit=4
          ->  Index Scan using usuario_pkey on usuario  (cost=0.27..2.49 rows=1 width=22) (never executed)
                Index Cond: (id = token.usuario_id)
                Filter: (situacao = 'ativo'::situacao)

```

### contarPedidosNaUltimaHora — depois da limpeza

Tempo no banco (ms), por comando, nas 3 vezes: 0.025 | 0.039 | 0.029

```
  Query Text: SELECT COUNT(*) AS "_count$_all" FROM (SELECT "public"."token"."id" FROM "public"."token" WHERE ("public"."token"."usuario_id" = $1 AND "public"."token"."tipo" = CAST($2::text AS "public"."tipo_de_token") AND "public"."token"."criado_em" > $3) OFFSET $4) AS "sub"
  Aggregate  (cost=1.49..1.50 rows=1 width=8) (actual time=0.036..0.037 rows=1 loops=1)
    Buffers: shared hit=3
    ->  Index Only Scan using token_usuario_id_tipo_criado_em_idx on token  (cost=0.28..1.45 rows=3 width=16) (actual time=0.033..0.034 rows=3 loops=1)
          Index Cond: ((usuario_id = '<uuid>'::uuid) AND (tipo = ('redefinir_senha'::cstring)::tipo_de_token) AND (criado_em > '<agora>'::timestamp with time zone))
          Heap Fetches: 0
          Buffers: shared hit=3

```

### listarPagina sem filtro — depois da limpeza

Tempo no banco (ms), por comando, nas 3 vezes: 0.138 | 0.102 | 0.091

```
  Query Text: WITH base AS ( SELECT u.id, u.nome, u.email, u.papel, u.ultimo_acesso AS "ultimoAcesso", u.criado_em AS "criadoEm", CASE WHEN u.situacao = 'convidado' AND EXISTS ( SELECT 1 FROM token t WHERE t.usuario_id = u.id AND t.tipo = 'convite' AND t.usado_em IS NULL AND t.invalidado_em IS NULL AND t.expira_em > $1::timestamptz ) THEN 'convite_pendente' WHEN u.situacao = 'convidado' THEN 'convite_expirado' WHEN u.situacao = 'ativo' AND u.bloqueado_ate IS NOT NULL AND u.bloqueado_ate > $2::timestamptz THEN 'bloqueado' WHEN u.situacao = 'ativo' THEN 'ativo' ELSE 'desativado' END AS situacao FROM usuario u WHERE u.situacao <> 'excluido' ) SELECT *, count(*) OVER()::int AS total FROM base WHERE $3::text IS NULL OR situacao = $4::text ORDER BY "criadoEm", id LIMIT $5 OFFSET $6
  Limit  (cost=8.13..127.38 rows=25 width=103) (actual time=0.083..0.088 rows=25 loops=1)
    Buffers: shared hit=2
    ->  Result  (cost=8.13..532.83 rows=110 width=103) (actual time=0.082..0.086 rows=25 loops=1)
          Buffers: shared hit=2
          ->  Sort  (cost=8.13..8.40 rows=110 width=83) (actual time=0.080..0.081 rows=25 loops=1)
                Sort Key: u.criado_em, u.id
                Sort Method: top-N heapsort  Memory: 31kB
                Buffers: shared hit=2
                ->  WindowAgg  (cost=4.71..5.03 rows=110 width=83) (actual time=0.043..0.054 rows=110 loops=1)
                      Buffers: shared hit=2
                      ->  Seq Scan on usuario u  (cost=0.00..3.38 rows=110 width=79) (actual time=0.011..0.021 rows=110 loops=1)
                            Filter: (situacao <> 'excluido'::situacao)
                            Buffers: shared hit=2
          SubPlan 2
            ->  Bitmap Heap Scan on token t  (cost=80.50..395.64 rows=93 width=16) (never executed)
                  Recheck Cond: (tipo = 'convite'::tipo_de_token)
                  Filter: ((usado_em IS NULL) AND (invalidado_em IS NULL) AND (expira_em > '<agora>'::timestamp with time zone))
                  ->  Bitmap Index Scan on token_usuario_id_tipo_criado_em_idx  (cost=0.00..80.47 rows=343 width=0) (never executed)
                        Index Cond: (tipo = 'convite'::tipo_de_token)

```

### listarPagina com filtro convite_pendente — depois da limpeza

Tempo no banco (ms), por comando, nas 3 vezes: 0.131 | 0.12 | 0.129

```
  Query Text: WITH base AS ( SELECT u.id, u.nome, u.email, u.papel, u.ultimo_acesso AS "ultimoAcesso", u.criado_em AS "criadoEm", CASE WHEN u.situacao = 'convidado' AND EXISTS ( SELECT 1 FROM token t WHERE t.usuario_id = u.id AND t.tipo = 'convite' AND t.usado_em IS NULL AND t.invalidado_em IS NULL AND t.expira_em > $1::timestamptz ) THEN 'convite_pendente' WHEN u.situacao = 'convidado' THEN 'convite_expirado' WHEN u.situacao = 'ativo' AND u.bloqueado_ate IS NOT NULL AND u.bloqueado_ate > $2::timestamptz THEN 'bloqueado' WHEN u.situacao = 'ativo' THEN 'ativo' ELSE 'desativado' END AS situacao FROM usuario u WHERE u.situacao <> 'excluido' ) SELECT *, count(*) OVER()::int AS total FROM base WHERE $3::text IS NULL OR situacao = $4::text ORDER BY "criadoEm", id LIMIT $5 OFFSET $6
  Limit  (cost=526.73..531.50 rows=1 width=103) (actual time=0.091..0.101 rows=10 loops=1)
    Buffers: shared hit=62
    ->  Result  (cost=526.73..531.50 rows=1 width=103) (actual time=0.089..0.098 rows=10 loops=1)
          Buffers: shared hit=62
          ->  Sort  (cost=526.73..526.73 rows=1 width=83) (actual time=0.083..0.084 rows=10 loops=1)
                Sort Key: u.criado_em, u.id
                Sort Method: quicksort  Memory: 26kB
                Buffers: shared hit=32
                ->  WindowAgg  (cost=0.00..526.72 rows=1 width=83) (actual time=0.058..0.059 rows=10 loops=1)
                      Buffers: shared hit=32
                      ->  Seq Scan on usuario u  (cost=0.00..526.70 rows=1 width=79) (actual time=0.037..0.051 rows=10 loops=1)
                            Filter: ((situacao <> 'excluido'::situacao) AND (CASE WHEN ((situacao = 'convidado'::situacao) AND EXISTS(SubPlan 3)) THEN 'convite_pendente'::text WHEN (situacao = 'convidado'::situacao) THEN 'convite_expirado'::text WHEN ((situacao = 'ativo'::situacao) AND (bloqueado_ate IS NOT NULL) AND (bloqueado_ate > '<agora>'::timestamp with time zone)) THEN 'bloqueado'::text WHEN (situacao = 'ativo'::situacao) THEN 'ativo'::text ELSE 'desativado'::text END = 'convite_pendente'::text))
                            Rows Removed by Filter: 100
                            Buffers: shared hit=32
                            SubPlan 3
                              ->  Index Scan using token_usuario_id_tipo_criado_em_idx on token t_1  (cost=0.28..4.74 rows=1 width=0) (actual time=0.002..0.002 rows=1 loops=10)
                                    Index Cond: ((usuario_id = u.id) AND (tipo = 'convite'::tipo_de_token))
                                    Filter: ((usado_em IS NULL) AND (invalidado_em IS NULL) AND (expira_em > '<agora>'::timestamp with time zone))
                                    Buffers: shared hit=30
          SubPlan 1
            ->  Index Scan using token_usuario_id_tipo_criado_em_idx on token t  (cost=0.28..4.74 rows=1 width=0) (actual time=0.001..0.001 rows=1 loops=10)
                  Index Cond: ((usuario_id = u.id) AND (tipo = 'convite'::tipo_de_token))
                  Filter: ((usado_em IS NULL) AND (invalidado_em IS NULL) AND (expira_em > '<agora>'::timestamp with time zone))
                  Buffers: shared hit=30

```

### listarPagina com filtro ativo, página 3 — depois da limpeza

Tempo no banco (ms), por comando, nas 3 vezes: 0.21 | 0.124 | 0.126

```
  Query Text: WITH base AS ( SELECT u.id, u.nome, u.email, u.papel, u.ultimo_acesso AS "ultimoAcesso", u.criado_em AS "criadoEm", CASE WHEN u.situacao = 'convidado' AND EXISTS ( SELECT 1 FROM token t WHERE t.usuario_id = u.id AND t.tipo = 'convite' AND t.usado_em IS NULL AND t.invalidado_em IS NULL AND t.expira_em > $1::timestamptz ) THEN 'convite_pendente' WHEN u.situacao = 'convidado' THEN 'convite_expirado' WHEN u.situacao = 'ativo' AND u.bloqueado_ate IS NOT NULL AND u.bloqueado_ate > $2::timestamptz THEN 'bloqueado' WHEN u.situacao = 'ativo' THEN 'ativo' ELSE 'desativado' END AS situacao FROM usuario u WHERE u.situacao <> 'excluido' ) SELECT *, count(*) OVER()::int AS total FROM base WHERE $3::text IS NULL OR situacao = $4::text ORDER BY "criadoEm", id LIMIT $5 OFFSET $6
  Limit  (cost=531.50..536.27 rows=1 width=103) (actual time=0.107..0.112 rows=25 loops=1)
    Buffers: shared hit=32
    ->  Result  (cost=526.73..531.50 rows=1 width=103) (actual time=0.100..0.109 rows=75 loops=1)
          Buffers: shared hit=32
          ->  Sort  (cost=526.73..526.73 rows=1 width=83) (actual time=0.099..0.101 rows=75 loops=1)
                Sort Key: u.criado_em, u.id
                Sort Method: quicksort  Memory: 38kB
                Buffers: shared hit=32
                ->  WindowAgg  (cost=0.00..526.72 rows=1 width=83) (actual time=0.070..0.078 rows=100 loops=1)
                      Buffers: shared hit=32
                      ->  Seq Scan on usuario u  (cost=0.00..526.70 rows=1 width=79) (actual time=0.013..0.051 rows=100 loops=1)
                            Filter: ((situacao <> 'excluido'::situacao) AND (CASE WHEN ((situacao = 'convidado'::situacao) AND EXISTS(SubPlan 3)) THEN 'convite_pendente'::text WHEN (situacao = 'convidado'::situacao) THEN 'convite_expirado'::text WHEN ((situacao = 'ativo'::situacao) AND (bloqueado_ate IS NOT NULL) AND (bloqueado_ate > '<agora>'::timestamp with time zone)) THEN 'bloqueado'::text WHEN (situacao = 'ativo'::situacao) THEN 'ativo'::text ELSE 'desativado'::text END = 'ativo'::text))
                            Rows Removed by Filter: 10
                            Buffers: shared hit=32
                            SubPlan 3
                              ->  Index Scan using token_usuario_id_tipo_criado_em_idx on token t_1  (cost=0.28..4.74 rows=1 width=0) (actual time=0.002..0.002 rows=1 loops=10)
                                    Index Cond: ((usuario_id = u.id) AND (tipo = 'convite'::tipo_de_token))
                                    Filter: ((usado_em IS NULL) AND (invalidado_em IS NULL) AND (expira_em > '<agora>'::timestamp with time zone))
                                    Buffers: shared hit=30
          SubPlan 1
            ->  Index Scan using token_usuario_id_tipo_criado_em_idx on token t  (cost=0.28..4.74 rows=1 width=0) (never executed)
                  Index Cond: ((usuario_id = u.id) AND (tipo = 'convite'::tipo_de_token))
                  Filter: ((usado_em IS NULL) AND (invalidado_em IS NULL) AND (expira_em > '<agora>'::timestamp with time zone))

```

### contarEnviosDe (sob a trava de envios) — depois da limpeza

Tempo no banco (ms), por comando, nas 3 vezes: 0.01 + 2.905 | 0.008 + 0.997 | 0.005 + 0.953

```
  Query Text: SELECT pg_advisory_xact_lock(2, hashtext($1))
  Result  (cost=0.00..0.01 rows=1 width=4) (actual time=0.004..0.004 rows=1 loops=1)

  Query Text: SELECT COUNT(*) AS "_count$_all" FROM (SELECT "public"."atividade"."id" FROM "public"."atividade" WHERE ("public"."atividade"."usuario_id" = $1 AND "public"."atividade"."criado_em" > $2 AND "public"."atividade"."acao" IN ($3,$4,$5,$6)) OFFSET $7) AS "sub"
  Aggregate  (cost=111.78..111.79 rows=1 width=8) (actual time=0.993..0.994 rows=1 loops=1)
    Buffers: shared hit=1672
    ->  Index Scan using atividade_criado_em_idx on atividade  (cost=0.42..111.77 rows=1 width=16) (actual time=0.991..0.991 rows=0 loops=1)
          Index Cond: (criado_em > '<agora>'::timestamp with time zone)
          Filter: ((usuario_id = '<uuid>'::uuid) AND (acao = ANY ('{convite_enviado,convite_reenviado,troca_email_pedida,link_de_senha_enviado}'::text[])))
          Rows Removed by Filter: 1667
          Buffers: shared hit=1672

```

### trabalho do esqueci (ler, travar, contar, invalidar e emitir) — depois da limpeza

Tempo no banco (ms), por comando, nas 3 vezes: 0.044 + 0.049 + 0.029 + 0.182 + 0.24 | 0.053 + 0.043 + 0.029 + 0.073 + 0.152 | 0.026 + 0.041 + 0.027 + 0.071 + 0.14

```
  Query Text: SELECT "public"."usuario"."id", "public"."usuario"."nome", "public"."usuario"."email", "public"."usuario"."papel"::text, "public"."usuario"."situacao"::text, "public"."usuario"."senha_hash", "public"."usuario"."criado_em" FROM "public"."usuario" WHERE ("public"."usuario"."email" = $1 AND 1=1) LIMIT $2 OFFSET $3
  Limit  (cost=0.27..2.50 rows=1 width=121) (actual time=0.044..0.045 rows=1 loops=1)
    Buffers: shared hit=3
    ->  Index Scan using usuario_email_key on usuario  (cost=0.27..2.50 rows=1 width=121) (actual time=0.043..0.043 rows=1 loops=1)
          Index Cond: (email = '<email>'::text)
          Buffers: shared hit=3

  Query Text: SELECT id, situacao FROM usuario WHERE id = $1::uuid FOR NO KEY UPDATE
  LockRows  (cost=0.27..2.50 rows=1 width=26) (actual time=0.039..0.041 rows=1 loops=1)
    Buffers: shared hit=5
    ->  Index Scan using usuario_pkey on usuario  (cost=0.27..2.49 rows=1 width=26) (actual time=0.026..0.027 rows=1 loops=1)
          Index Cond: (id = '<uuid>'::uuid)
          Buffers: shared hit=3

  Query Text: SELECT COUNT(*) AS "_count$_all" FROM (SELECT "public"."token"."id" FROM "public"."token" WHERE ("public"."token"."usuario_id" = $1 AND "public"."token"."tipo" = CAST($2::text AS "public"."tipo_de_token") AND "public"."token"."criado_em" > $3) OFFSET $4) AS "sub"
  Aggregate  (cost=1.52..1.53 rows=1 width=8) (actual time=0.028..0.028 rows=1 loops=1)
    Buffers: shared hit=4
    ->  Index Only Scan using token_usuario_id_tipo_criado_em_idx on token  (cost=0.28..1.47 rows=4 width=16) (actual time=0.022..0.025 rows=4 loops=1)
          Index Cond: ((usuario_id = '<uuid>'::uuid) AND (tipo = ('redefinir_senha'::cstring)::tipo_de_token) AND (criado_em > '<agora>'::timestamp with time zone))
          Heap Fetches: 1
          Buffers: shared hit=4

  Query Text: UPDATE "public"."token" SET "invalidado_em" = $1 WHERE ("public"."token"."usuario_id" = $2 AND "public"."token"."usado_em" IS NULL AND "public"."token"."invalidado_em" IS NULL AND "public"."token"."tipo" IN (CAST($3::text AS "public"."tipo_de_token")))
  Update on token  (cost=0.28..5.86 rows=0 width=0) (actual time=0.072..0.073 rows=0 loops=1)
    Buffers: shared hit=18
    ->  Index Scan using token_usuario_id_tipo_criado_em_idx on token  (cost=0.28..5.86 rows=1 width=14) (actual time=0.026..0.027 rows=1 loops=1)
          Index Cond: ((usuario_id = '<uuid>'::uuid) AND (tipo = ('redefinir_senha'::cstring)::tipo_de_token))
          Filter: ((usado_em IS NULL) AND (invalidado_em IS NULL))
          Rows Removed by Filter: 3
          Buffers: shared hit=6

  Query Text: INSERT INTO "public"."token" ("usuario_id","tipo","hash","criado_em","expira_em") VALUES ($1,CAST($2::text AS "public"."tipo_de_token"),$3,$4,$5) RETURNING "public"."token"."id", "public"."token"."usuario_id", "public"."token"."tipo"::text, "public"."token"."hash", "public"."token"."criado_em", "public"."token"."expira_em", "public"."token"."usado_em", "public"."token"."invalidado_em", "public"."token"."email_novo"
  Insert on token  (cost=0.00..0.02 rows=1 width=132) (actual time=0.078..0.079 rows=1 loops=1)
    Buffers: shared hit=8
    ->  Result  (cost=0.00..0.02 rows=1 width=132) (actual time=0.017..0.017 rows=1 loops=1)

```

### invalidarTokensDoUsuario (desativar, trocar senha) — depois da limpeza

Tempo no banco (ms), por comando, nas 3 vezes: 0.084 | 0.041 | 0.042

```
  Query Text: UPDATE "public"."token" SET "invalidado_em" = $1 WHERE ("public"."token"."usuario_id" = $2 AND "public"."token"."usado_em" IS NULL AND "public"."token"."invalidado_em" IS NULL)
  Update on token  (cost=0.28..12.55 rows=0 width=0) (actual time=0.040..0.041 rows=0 loops=1)
    Buffers: shared hit=13
    ->  Index Scan using token_usuario_id_tipo_criado_em_idx on token  (cost=0.28..12.55 rows=3 width=14) (actual time=0.040..0.040 rows=0 loops=1)
          Index Cond: (usuario_id = '<uuid>'::uuid)
          Filter: ((usado_em IS NULL) AND (invalidado_em IS NULL))
          Rows Removed by Filter: 10
          Buffers: shared hit=13

```

## Limpeza: o primeiro e o último lote de cada tabela (2ª rodada, 100 mil vencidas e 100 mil que ficam)

### tentativa_desconhecida: primeiro lote

```
  Query Text: WITH lote AS MATERIALIZED ( SELECT chave FROM tentativa_desconhecida WHERE primeira_falha_em <= $1::timestamptz - make_interval(mins => $2::int) AND (bloqueado_ate IS NULL OR bloqueado_ate <= $3::timestamptz) LIMIT $4::int FOR UPDATE SKIP LOCKED ) DELETE FROM tentativa_desconhecida WHERE chave IN (SELECT chave FROM lote)
  Delete on tentativa_desconhecida  (cost=364.00..4814.62 rows=0 width=0) (actual time=28.098..28.101 rows=0 loops=1)
    Buffers: shared hit=16969
    CTE lote
      ->  Limit  (cost=0.30..201.50 rows=5000 width=39) (actual time=0.022..2.200 rows=5000 loops=1)
            Buffers: shared hit=10052
            ->  LockRows  (cost=0.30..4052.71 rows=100707 width=39) (actual time=0.022..1.984 rows=5000 loops=1)
                  Buffers: shared hit=10052
                  ->  Index Scan using tentativa_desconhecida_primeira_falha_em_idx on tentativa_desconhecida tentativa_desconhecida_1  (cost=0.30..3045.64 rows=100707 width=39) (actual time=0.015..0.539 rows=5000 loops=1)
                        Index Cond: (primeira_falha_em <= ('<agora>'::timestamp with time zone - '00:15:00'::interval))
                        Filter: ((bloqueado_ate IS NULL) OR (bloqueado_ate <= '<agora>'::timestamp with time zone))
                        Buffers: shared hit=52
    ->  Hash Semi Join  (cost=162.50..4613.12 rows=5000 width=62) (actual time=4.212..27.114 rows=5000 loops=1)
          Hash Cond: (tentativa_desconhecida.chave = lote.chave)
          Buffers: shared hit=11922
          ->  Seq Scan on tentativa_desconhecida  (cost=0.00..3870.00 rows=200000 width=39) (actual time=0.008..9.871 rows=200000 loops=1)
                Buffers: shared hit=1870
          ->  Hash  (cost=100.00..100.00 rows=5000 width=88) (actual time=4.175..4.176 rows=5000 loops=1)
                Buckets: 8192  Batches: 1  Memory Usage: 646kB
                Buffers: shared hit=10052
                ->  CTE Scan on lote  (cost=0.00..100.00 rows=5000 width=88) (actual time=0.025..3.439 rows=5000 loops=1)
                      Buffers: shared hit=10052
```

### tentativa_desconhecida: último lote

```
  Query Text: WITH lote AS MATERIALIZED ( SELECT chave FROM tentativa_desconhecida WHERE primeira_falha_em <= $1::timestamptz - make_interval(mins => $2::int) AND (bloqueado_ate IS NULL OR bloqueado_ate <= $3::timestamptz) LIMIT $4::int FOR UPDATE SKIP LOCKED ) DELETE FROM tentativa_desconhecida WHERE chave IN (SELECT chave FROM lote)
  Delete on tentativa_desconhecida  (cost=364.00..4814.62 rows=0 width=0) (actual time=1.607..1.610 rows=0 loops=1)
    Buffers: shared hit=1071 dirtied=4
    CTE lote
      ->  Limit  (cost=0.30..201.50 rows=5000 width=39) (actual time=0.531..0.532 rows=0 loops=1)
            Buffers: shared hit=135 dirtied=4
            ->  LockRows  (cost=0.30..4052.71 rows=100707 width=39) (actual time=0.530..0.530 rows=0 loops=1)
                  Buffers: shared hit=135 dirtied=4
                  ->  Index Scan using tentativa_desconhecida_primeira_falha_em_idx on tentativa_desconhecida tentativa_desconhecida_1  (cost=0.30..3045.64 rows=100707 width=39) (actual time=0.529..0.529 rows=0 loops=1)
                        Index Cond: (primeira_falha_em <= ('<agora>'::timestamp with time zone - '00:15:00'::interval))
                        Filter: ((bloqueado_ate IS NULL) OR (bloqueado_ate <= '<agora>'::timestamp with time zone))
                        Buffers: shared hit=135 dirtied=4
    ->  Hash Semi Join  (cost=162.50..4613.12 rows=5000 width=62) (actual time=1.606..1.607 rows=0 loops=1)
          Hash Cond: (tentativa_desconhecida.chave = lote.chave)
          Buffers: shared hit=1071 dirtied=4
          ->  Seq Scan on tentativa_desconhecida  (cost=0.00..3870.00 rows=200000 width=39) (actual time=1.006..1.007 rows=1 loops=1)
                Buffers: shared hit=936
          ->  Hash  (cost=100.00..100.00 rows=5000 width=88) (actual time=0.533..0.533 rows=0 loops=1)
                Buckets: 8192  Batches: 1  Memory Usage: 64kB
                Buffers: shared hit=135 dirtied=4
                ->  CTE Scan on lote  (cost=0.00..100.00 rows=5000 width=88) (actual time=0.532..0.532 rows=0 loops=1)
                      Buffers: shared hit=135 dirtied=4
```

### sessao: primeiro lote

```
  Query Text: WITH lote AS MATERIALIZED ( SELECT id FROM sessao WHERE expira_em <= $1::timestamptz LIMIT $2::int FOR UPDATE SKIP LOCKED ) DELETE FROM sessao WHERE id IN (SELECT id FROM lote)
  Delete on sessao  (cost=533.70..7457.15 rows=0 width=0) (actual time=14.423..14.425 rows=0 loops=1)
    Buffers: shared hit=37684
    CTE lote
      ->  Limit  (cost=0.00..420.78 rows=5000 width=22) (actual time=3.696..5.783 rows=5000 loops=1)
            Buffers: shared hit=12562
            ->  LockRows  (cost=0.00..8374.07 rows=99507 width=22) (actual time=3.695..5.567 rows=5000 loops=1)
                  Buffers: shared hit=12562
                  ->  Seq Scan on sessao sessao_1  (cost=0.00..7379.00 rows=99507 width=22) (actual time=3.685..4.047 rows=5000 loops=1)
                        Filter: (expira_em <= '<agora>'::timestamp with time zone)
                        Rows Removed by Filter: 100000
                        Buffers: shared hit=2562
    ->  Nested Loop  (cost=112.92..7036.37 rows=5000 width=46) (actual time=7.646..13.427 rows=5000 loops=1)
          Buffers: shared hit=32562
          ->  HashAggregate  (cost=112.50..162.50 rows=5000 width=56) (actual time=7.632..7.970 rows=5000 loops=1)
                Group Key: lote.id
                Batches: 1  Memory Usage: 977kB
                Buffers: shared hit=12562
                ->  CTE Scan on lote  (cost=0.00..100.00 rows=5000 width=56) (actual time=3.700..6.790 rows=5000 loops=1)
                      Buffers: shared hit=12562
          ->  Index Scan using sessao_pkey on sessao  (cost=0.42..1.40 rows=1 width=22) (actual time=0.001..0.001 rows=1 loops=5000)
                Index Cond: (id = lote.id)
                Buffers: shared hit=20000
```

### sessao: último lote

```
  Query Text: WITH lote AS MATERIALIZED ( SELECT id FROM sessao WHERE expira_em <= $1::timestamptz LIMIT $2::int FOR UPDATE SKIP LOCKED ) DELETE FROM sessao WHERE id IN (SELECT id FROM lote)
  Delete on sessao  (cost=533.70..7457.15 rows=0 width=0) (actual time=6.304..6.306 rows=0 loops=1)
    Buffers: shared hit=4879
    CTE lote
      ->  Limit  (cost=0.00..420.78 rows=5000 width=22) (actual time=6.285..6.286 rows=0 loops=1)
            Buffers: shared hit=4879
            ->  LockRows  (cost=0.00..8374.07 rows=99507 width=22) (actual time=6.284..6.284 rows=0 loops=1)
                  Buffers: shared hit=4879
                  ->  Seq Scan on sessao sessao_1  (cost=0.00..7379.00 rows=99507 width=22) (actual time=6.283..6.283 rows=0 loops=1)
                        Filter: (expira_em <= '<agora>'::timestamp with time zone)
                        Rows Removed by Filter: 100000
                        Buffers: shared hit=4879
    ->  Nested Loop  (cost=112.92..7036.37 rows=5000 width=46) (actual time=6.303..6.304 rows=0 loops=1)
          Buffers: shared hit=4879
          ->  HashAggregate  (cost=112.50..162.50 rows=5000 width=56) (actual time=6.302..6.303 rows=0 loops=1)
                Group Key: lote.id
                Batches: 1  Memory Usage: 217kB
                Buffers: shared hit=4879
                ->  CTE Scan on lote  (cost=0.00..100.00 rows=5000 width=56) (actual time=6.286..6.286 rows=0 loops=1)
                      Buffers: shared hit=4879
          ->  Index Scan using sessao_pkey on sessao  (cost=0.42..1.40 rows=1 width=22) (never executed)
                Index Cond: (id = lote.id)
```

### token: primeiro lote

```
  Query Text: WITH lote AS MATERIALIZED ( SELECT id FROM token WHERE expira_em <= $1::timestamptz AND criado_em <= $2::timestamptz - interval '1 hour' LIMIT $3::int FOR UPDATE SKIP LOCKED ) DELETE FROM token WHERE id IN (SELECT id FROM lote)
  Delete on token  (cost=931.54..7692.84 rows=0 width=0) (actual time=14.118..14.120 rows=0 loops=1)
    Buffers: shared hit=35215
    CTE lote
      ->  Limit  (cost=0.00..818.62 rows=5000 width=22) (actual time=0.015..2.238 rows=5000 loops=1)
            Buffers: shared hit=10108
            ->  LockRows  (cost=0.00..8260.54 rows=50454 width=22) (actual time=0.014..2.013 rows=5000 loops=1)
                  Buffers: shared hit=10108
                  ->  Seq Scan on token token_1  (cost=0.00..7756.00 rows=50454 width=22) (actual time=0.010..0.598 rows=5000 loops=1)
                        Filter: ((expira_em <= '<agora>'::timestamp with time zone) AND (criado_em <= ('<agora>'::timestamp with time zone - '01:00:00'::interval)))
                        Buffers: shared hit=108
    ->  Nested Loop  (cost=112.92..6874.22 rows=5000 width=46) (actual time=4.344..13.006 rows=5000 loops=1)
          Buffers: shared hit=30108
          ->  HashAggregate  (cost=112.50..162.50 rows=5000 width=56) (actual time=4.319..4.792 rows=5000 loops=1)
                Group Key: lote.id
                Batches: 1  Memory Usage: 977kB
                Buffers: shared hit=10108
                ->  CTE Scan on lote  (cost=0.00..100.00 rows=5000 width=56) (actual time=0.018..3.434 rows=5000 loops=1)
                      Buffers: shared hit=10108
          ->  Index Scan using token_pkey on token  (cost=0.42..1.36 rows=1 width=22) (actual time=0.001..0.001 rows=1 loops=5000)
                Index Cond: (id = lote.id)
                Buffers: shared hit=20000
```

### token: último lote

```
  Query Text: WITH lote AS MATERIALIZED ( SELECT id FROM token WHERE expira_em <= $1::timestamptz AND criado_em <= $2::timestamptz - interval '1 hour' LIMIT $3::int FOR UPDATE SKIP LOCKED ) DELETE FROM token WHERE id IN (SELECT id FROM lote)
  Delete on token  (cost=931.54..7692.84 rows=0 width=0) (actual time=12.287..12.289 rows=0 loops=1)
    Buffers: shared hit=4256
    CTE lote
      ->  Limit  (cost=0.00..818.62 rows=5000 width=22) (actual time=12.266..12.267 rows=0 loops=1)
            Buffers: shared hit=4256
            ->  LockRows  (cost=0.00..8260.54 rows=50454 width=22) (actual time=12.265..12.266 rows=0 loops=1)
                  Buffers: shared hit=4256
                  ->  Seq Scan on token token_1  (cost=0.00..7756.00 rows=50454 width=22) (actual time=12.265..12.265 rows=0 loops=1)
                        Filter: ((expira_em <= '<agora>'::timestamp with time zone) AND (criado_em <= ('<agora>'::timestamp with time zone - '01:00:00'::interval)))
                        Rows Removed by Filter: 100000
                        Buffers: shared hit=4256
    ->  Nested Loop  (cost=112.92..6874.22 rows=5000 width=46) (actual time=12.286..12.287 rows=0 loops=1)
          Buffers: shared hit=4256
          ->  HashAggregate  (cost=112.50..162.50 rows=5000 width=56) (actual time=12.285..12.286 rows=0 loops=1)
                Group Key: lote.id
                Batches: 1  Memory Usage: 217kB
                Buffers: shared hit=4256
                ->  CTE Scan on lote  (cost=0.00..100.00 rows=5000 width=56) (actual time=12.268..12.268 rows=0 loops=1)
                      Buffers: shared hit=4256
          ->  Index Scan using token_pkey on token  (cost=0.42..1.36 rows=1 width=22) (never executed)
                Index Cond: (id = lote.id)
```

### atividade: primeiro lote

```
  Query Text: WITH lote AS MATERIALIZED ( SELECT id FROM atividade WHERE criado_em < $1::timestamptz - interval '12 months' LIMIT $2::int FOR UPDATE SKIP LOCKED ) DELETE FROM atividade WHERE id IN (SELECT id FROM lote)
  Delete on atividade  (cost=423.22..5428.84 rows=0 width=0) (actual time=27.295..27.299 rows=0 loops=1)
    Buffers: shared hit=17575
    CTE lote
      ->  Limit  (cost=0.42..260.72 rows=5000 width=22) (actual time=0.022..2.679 rows=5000 loops=1)
            Buffers: shared hit=10088
            ->  LockRows  (cost=0.42..5175.86 rows=99414 width=22) (actual time=0.021..2.103 rows=5000 loops=1)
                  Buffers: shared hit=10088
                  ->  Index Scan using atividade_criado_em_idx on atividade atividade_1  (cost=0.42..4181.72 rows=99414 width=22) (actual time=0.016..0.559 rows=5000 loops=1)
                        Index Cond: (criado_em < ('<agora>'::timestamp with time zone - '1 year'::interval))
                        Buffers: shared hit=88
    ->  Hash Semi Join  (cost=162.50..5168.12 rows=5000 width=46) (actual time=14.905..26.087 rows=5000 loops=1)
          Hash Cond: (atividade.id = lote.id)
          Buffers: shared hit=12513
          ->  Seq Scan on atividade  (cost=0.00..4425.00 rows=200000 width=22) (actual time=0.012..10.463 rows=200000 loops=1)
                Buffers: shared hit=2425
          ->  Hash  (cost=100.00..100.00 rows=5000 width=56) (actual time=4.465..4.466 rows=5000 loops=1)
                Buckets: 8192  Batches: 1  Memory Usage: 480kB
                Buffers: shared hit=10088
                ->  CTE Scan on lote  (cost=0.00..100.00 rows=5000 width=56) (actual time=0.025..3.822 rows=5000 loops=1)
                      Buffers: shared hit=10088
```

### atividade: último lote

```
  Query Text: WITH lote AS MATERIALIZED ( SELECT id FROM atividade WHERE criado_em < $1::timestamptz - interval '12 months' LIMIT $2::int FOR UPDATE SKIP LOCKED ) DELETE FROM atividade WHERE id IN (SELECT id FROM lote)
  Delete on atividade  (cost=423.22..5428.84 rows=0 width=0) (actual time=1.168..1.172 rows=0 loops=1)
    Buffers: shared hit=1793
    CTE lote
      ->  Limit  (cost=0.42..260.72 rows=5000 width=22) (actual time=0.591..0.592 rows=0 loops=1)
            Buffers: shared hit=579
            ->  LockRows  (cost=0.42..5175.86 rows=99414 width=22) (actual time=0.591..0.591 rows=0 loops=1)
                  Buffers: shared hit=579
                  ->  Index Scan using atividade_criado_em_idx on atividade atividade_1  (cost=0.42..4181.72 rows=99414 width=22) (actual time=0.590..0.591 rows=0 loops=1)
                        Index Cond: (criado_em < ('<agora>'::timestamp with time zone - '1 year'::interval))
                        Buffers: shared hit=579
    ->  Hash Semi Join  (cost=162.50..5168.12 rows=5000 width=46) (actual time=1.168..1.171 rows=0 loops=1)
          Hash Cond: (atividade.id = lote.id)
          Buffers: shared hit=1793
          ->  Seq Scan on atividade  (cost=0.00..4425.00 rows=200000 width=22) (actual time=0.553..0.554 rows=1 loops=1)
                Buffers: shared hit=1214
          ->  Hash  (cost=100.00..100.00 rows=5000 width=56) (actual time=0.593..0.595 rows=0 loops=1)
                Buckets: 8192  Batches: 1  Memory Usage: 64kB
                Buffers: shared hit=579
                ->  CTE Scan on lote  (cost=0.00..100.00 rows=5000 width=56) (actual time=0.592..0.593 rows=0 loops=1)
                      Buffers: shared hit=579
```

## Autenticação durante a carga (20 conexões, 2ª rodada; 1 em cada 1.000 consultas amostrada)

### 1 CPU: o típico (mediana)

```
  Query Text: SELECT s.id, s.lembrar, s.expira_em AS "expiraEm", s.limite_em AS "limiteEm", u.id AS "usuarioId", u.nome, u.email, u.papel FROM sessao s JOIN usuario u ON u.id = s.usuario_id WHERE s.token_hash = $1 AND s.expira_em > $2::timestamptz AND u.situacao = 'ativo'::situacao LIMIT 1
  Limit  (cost=0.56..5.04 rows=1 width=82) (actual time=0.026..0.027 rows=1 loops=1)
    Buffers: shared hit=6
    ->  Nested Loop  (cost=0.56..5.04 rows=1 width=82) (actual time=0.026..0.026 rows=1 loops=1)
          Buffers: shared hit=6
          ->  Index Scan using sessao_token_hash_key on sessao s  (cost=0.41..2.64 rows=1 width=49) (actual time=0.013..0.013 rows=1 loops=1)
                Index Cond: (token_hash = '<hash>'::text)
                Filter: (expira_em > '<agora>'::timestamp with time zone)
                Buffers: shared hit=4
          ->  Index Scan using usuario_pkey on usuario u  (cost=0.14..2.36 rows=1 width=49) (actual time=0.010..0.011 rows=1 loops=1)
                Index Cond: (id = s.usuario_id)
                Filter: (situacao = 'ativo'::situacao)
                Buffers: shared hit=2
```

### 1 CPU: o mais lento da amostra

```
  Query Text: SELECT s.id, s.lembrar, s.expira_em AS "expiraEm", s.limite_em AS "limiteEm", u.id AS "usuarioId", u.nome, u.email, u.papel FROM sessao s JOIN usuario u ON u.id = s.usuario_id WHERE s.token_hash = $1 AND s.expira_em > $2::timestamptz AND u.situacao = 'ativo'::situacao LIMIT 1
  Limit  (cost=0.56..5.04 rows=1 width=82) (actual time=0.096..0.097 rows=1 loops=1)
    Buffers: shared hit=6
    ->  Nested Loop  (cost=0.56..5.04 rows=1 width=82) (actual time=0.096..0.096 rows=1 loops=1)
          Buffers: shared hit=6
          ->  Index Scan using sessao_token_hash_key on sessao s  (cost=0.41..2.64 rows=1 width=49) (actual time=0.083..0.083 rows=1 loops=1)
                Index Cond: (token_hash = '<hash>'::text)
                Filter: (expira_em > '<agora>'::timestamp with time zone)
                Buffers: shared hit=4
          ->  Index Scan using usuario_pkey on usuario u  (cost=0.14..2.36 rows=1 width=49) (actual time=0.010..0.010 rows=1 loops=1)
                Index Cond: (id = s.usuario_id)
                Filter: (situacao = 'ativo'::situacao)
                Buffers: shared hit=2
```

### 2 CPUs: o típico (mediana)

```
  Query Text: SELECT s.id, s.lembrar, s.expira_em AS "expiraEm", s.limite_em AS "limiteEm", u.id AS "usuarioId", u.nome, u.email, u.papel FROM sessao s JOIN usuario u ON u.id = s.usuario_id WHERE s.token_hash = $1 AND s.expira_em > $2::timestamptz AND u.situacao = 'ativo'::situacao LIMIT 1
  Limit  (cost=0.56..5.04 rows=1 width=82) (actual time=0.026..0.026 rows=1 loops=1)
    Buffers: shared hit=6
    ->  Nested Loop  (cost=0.56..5.04 rows=1 width=82) (actual time=0.025..0.025 rows=1 loops=1)
          Buffers: shared hit=6
          ->  Index Scan using sessao_token_hash_key on sessao s  (cost=0.41..2.64 rows=1 width=49) (actual time=0.016..0.016 rows=1 loops=1)
                Index Cond: (token_hash = '<hash>'::text)
                Filter: (expira_em > '<agora>'::timestamp with time zone)
                Buffers: shared hit=4
          ->  Index Scan using usuario_pkey on usuario u  (cost=0.14..2.36 rows=1 width=49) (actual time=0.007..0.007 rows=1 loops=1)
                Index Cond: (id = s.usuario_id)
                Filter: (situacao = 'ativo'::situacao)
                Buffers: shared hit=2
```

### 2 CPUs: o mais lento da amostra

```
  Query Text: SELECT s.id, s.lembrar, s.expira_em AS "expiraEm", s.limite_em AS "limiteEm", u.id AS "usuarioId", u.nome, u.email, u.papel FROM sessao s JOIN usuario u ON u.id = s.usuario_id WHERE s.token_hash = $1 AND s.expira_em > $2::timestamptz AND u.situacao = 'ativo'::situacao LIMIT 1
  Limit  (cost=0.56..5.04 rows=1 width=82) (actual time=0.096..0.097 rows=1 loops=1)
    Buffers: shared hit=6
    ->  Nested Loop  (cost=0.56..5.04 rows=1 width=82) (actual time=0.095..0.095 rows=1 loops=1)
          Buffers: shared hit=6
          ->  Index Scan using sessao_token_hash_key on sessao s  (cost=0.41..2.64 rows=1 width=49) (actual time=0.017..0.018 rows=1 loops=1)
                Index Cond: (token_hash = '<hash>'::text)
                Filter: (expira_em > '<agora>'::timestamp with time zone)
                Buffers: shared hit=4
          ->  Index Scan using usuario_pkey on usuario u  (cost=0.14..2.36 rows=1 width=49) (actual time=0.073..0.073 rows=1 loops=1)
                Index Cond: (id = s.usuario_id)
                Filter: (situacao = 'ativo'::situacao)
                Buffers: shared hit=2
```

### 28 CPUs: o típico (mediana)

```
  Query Text: SELECT s.id, s.lembrar, s.expira_em AS "expiraEm", s.limite_em AS "limiteEm", u.id AS "usuarioId", u.nome, u.email, u.papel FROM sessao s JOIN usuario u ON u.id = s.usuario_id WHERE s.token_hash = $1 AND s.expira_em > $2::timestamptz AND u.situacao = 'ativo'::situacao LIMIT 1
  Limit  (cost=0.56..5.04 rows=1 width=82) (actual time=0.020..0.021 rows=1 loops=1)
    Buffers: shared hit=6
    ->  Nested Loop  (cost=0.56..5.04 rows=1 width=82) (actual time=0.020..0.020 rows=1 loops=1)
          Buffers: shared hit=6
          ->  Index Scan using sessao_token_hash_key on sessao s  (cost=0.41..2.64 rows=1 width=49) (actual time=0.013..0.013 rows=1 loops=1)
                Index Cond: (token_hash = '<hash>'::text)
                Filter: (expira_em > '<agora>'::timestamp with time zone)
                Buffers: shared hit=4
          ->  Index Scan using usuario_pkey on usuario u  (cost=0.14..2.36 rows=1 width=49) (actual time=0.005..0.005 rows=1 loops=1)
                Index Cond: (id = s.usuario_id)
                Filter: (situacao = 'ativo'::situacao)
                Buffers: shared hit=2
```

### 28 CPUs: o mais lento da amostra

```
  Query Text: SELECT s.id, s.lembrar, s.expira_em AS "expiraEm", s.limite_em AS "limiteEm", u.id AS "usuarioId", u.nome, u.email, u.papel FROM sessao s JOIN usuario u ON u.id = s.usuario_id WHERE s.token_hash = $1 AND s.expira_em > $2::timestamptz AND u.situacao = 'ativo'::situacao LIMIT 1
  Limit  (cost=0.56..5.04 rows=1 width=82) (actual time=0.087..0.088 rows=1 loops=1)
    Buffers: shared hit=6
    ->  Nested Loop  (cost=0.56..5.04 rows=1 width=82) (actual time=0.086..0.086 rows=1 loops=1)
          Buffers: shared hit=6
          ->  Index Scan using sessao_token_hash_key on sessao s  (cost=0.41..2.64 rows=1 width=49) (actual time=0.053..0.053 rows=1 loops=1)
                Index Cond: (token_hash = '<hash>'::text)
                Filter: (expira_em > '<agora>'::timestamp with time zone)
                Buffers: shared hit=4
          ->  Index Scan using usuario_pkey on usuario u  (cost=0.14..2.36 rows=1 width=49) (actual time=0.028..0.029 rows=1 loops=1)
                Index Cond: (id = s.usuario_id)
                Filter: (situacao = 'ativo'::situacao)
                Buffers: shared hit=2
```

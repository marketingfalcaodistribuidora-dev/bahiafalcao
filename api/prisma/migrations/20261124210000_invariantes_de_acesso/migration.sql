-- Invariantes de acesso no banco (spec 002, T006; plano §3, decisão 27; review-gate do bloco A).
--
-- A migration 20261124200000_usuarios_e_sessoes já foi aplicada e não se edita. Esta põe no banco
-- o que o plano chama de invariante e a aplicação já respeita, para que um erro de código (ou uma
-- corrida entre dois pedidos) nunca deixe um estado impossível:
--
-- - sessao: `expira_em` nunca passa de `limite_em` (o teto de 90 dias desde o login).
-- - token: um link nunca expira antes de ser criado.
-- - usuario: a contagem de senhas erradas nunca é negativa.
-- - token: só um link de troca de e-mail PENDENTE por pessoa. É um índice único parcial (o Prisma
--   não o expressa no schema); atende à consulta "há troca pendente desta pessoa?" e, principalmente,
--   faz de dois pedidos de troca ao mesmo tempo um só vencedor. Quem emite (emitirToken) invalida os
--   pendentes antes de inserir, na mesma transação, então o fluxo normal nunca esbarra nele.
--
-- Rollback (as restrições não têm dado novo; podem sair a qualquer momento):
--   ALTER TABLE "sessao" DROP CONSTRAINT "sessao_expira_ate_o_limite";
--   ALTER TABLE "token" DROP CONSTRAINT "token_expira_depois_de_criar";
--   ALTER TABLE "usuario" DROP CONSTRAINT "usuario_tentativas_nao_negativas";
--   DROP INDEX "token_um_trocar_email_pendente";

ALTER TABLE "sessao" ADD CONSTRAINT "sessao_expira_ate_o_limite" CHECK ("expira_em" <= "limite_em");
ALTER TABLE "token" ADD CONSTRAINT "token_expira_depois_de_criar" CHECK ("expira_em" > "criado_em");
ALTER TABLE "usuario" ADD CONSTRAINT "usuario_tentativas_nao_negativas" CHECK ("tentativas_falhas" >= 0);

-- A tabela token é nova e pequena (nenhum dado em produção): índice comum, sem CONCURRENTLY.
CREATE UNIQUE INDEX "token_um_trocar_email_pendente" ON "token" ("usuario_id")
  WHERE "tipo" = 'trocar_email' AND "usado_em" IS NULL AND "invalidado_em" IS NULL;

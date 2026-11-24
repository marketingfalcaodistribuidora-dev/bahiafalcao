-- Acesso e usuários (spec 002, T002; plano §3; skill prisma-migration).
--
-- Tabelas: usuario, token, sessao, atividade e tentativa_desconhecida. O corpo vem do
-- `prisma migrate diff --from-empty --to-schema prisma/schema.prisma --script`; as restrições
-- CHECK no fim são escritas à mão, porque o Prisma não as expressa.
--
-- Por quê (resumo):
-- - usuario: e-mail único e sempre minúsculo (CA2.2, CA2.3); excluir apaga nome, e-mail e senha e
--   mantém o id (RN9, LGPD); o índice único aceita vários nulos, então o e-mail de quem foi excluído
--   volta a poder ser convidado.
-- - token e sessao: só o hash (RN23); `token.invalidado_em` invalida sem apagar, para contar os
--   pedidos de redefinição por hora (CA5.2).
-- - atividade: histórico sem nome nem e-mail (RN25), nunca apagado em cascata.
-- - tentativa_desconhecida: contador de login de e-mail inexistente, chave = HMAC do e-mail (CA7.3).
--
-- Índices (nenhum a mais; cada um com a consulta que o usa, plano §3):
--   usuario(email) único ........... login, convite repetido, troca de e-mail
--   token(hash) único .............. abrir um link
--   token(usuario_id, tipo, criado_em) contar pedidos por hora, invalidar, "convite expirado"
--   sessao(token_hash) único ....... autenticar toda requisição
--   sessao(usuario_id) ............. listar e revogar as sessões de uma pessoa
--   atividade(criado_em) ........... limpeza de 12 meses
--   tentativa_desconhecida(primeira_falha_em) limpeza em lotes
--
-- Rollback (o Prisma não gera "down"; reversível enquanto as tabelas estão vazias, depois só com
-- backup):
--   DROP TABLE atividade, sessao, token, tentativa_desconhecida, usuario;
--   DROP TYPE tipo_de_token; DROP TYPE situacao; DROP TYPE papel;

-- CreateEnum
CREATE TYPE "papel" AS ENUM ('admin', 'editor');

-- CreateEnum
CREATE TYPE "situacao" AS ENUM ('convidado', 'ativo', 'desativado', 'excluido');

-- CreateEnum
CREATE TYPE "tipo_de_token" AS ENUM ('convite', 'redefinir_senha', 'trocar_email');

-- CreateTable
CREATE TABLE "usuario" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "nome" TEXT,
    "email" TEXT,
    "senha_hash" TEXT,
    "papel" "papel" NOT NULL,
    "situacao" "situacao" NOT NULL,
    "tentativas_falhas" INTEGER NOT NULL DEFAULT 0,
    "primeira_falha_em" TIMESTAMPTZ(3),
    "bloqueado_ate" TIMESTAMPTZ(3),
    "ultimo_acesso" TIMESTAMPTZ(3),
    "criado_em" TIMESTAMPTZ(3) NOT NULL,
    "convidado_por" UUID,
    "excluido_em" TIMESTAMPTZ(3),

    CONSTRAINT "usuario_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "token" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "usuario_id" UUID NOT NULL,
    "tipo" "tipo_de_token" NOT NULL,
    "hash" TEXT NOT NULL,
    "criado_em" TIMESTAMPTZ(3) NOT NULL,
    "expira_em" TIMESTAMPTZ(3) NOT NULL,
    "usado_em" TIMESTAMPTZ(3),
    "invalidado_em" TIMESTAMPTZ(3),
    "email_novo" TEXT,

    CONSTRAINT "token_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sessao" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "usuario_id" UUID NOT NULL,
    "token_hash" TEXT NOT NULL,
    "criada_em" TIMESTAMPTZ(3) NOT NULL,
    "ultimo_uso" TIMESTAMPTZ(3) NOT NULL,
    "expira_em" TIMESTAMPTZ(3) NOT NULL,
    "limite_em" TIMESTAMPTZ(3) NOT NULL,
    "lembrar" BOOLEAN NOT NULL DEFAULT false,
    "navegador" TEXT,
    "sistema" TEXT,
    "ip" TEXT,

    CONSTRAINT "sessao_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "atividade" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "usuario_id" UUID,
    "acao" TEXT NOT NULL,
    "alvo_tipo" TEXT,
    "alvo_id" UUID,
    "resumo" TEXT,
    "ip" TEXT,
    "criado_em" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "atividade_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tentativa_desconhecida" (
    "chave" TEXT NOT NULL,
    "falhas" INTEGER NOT NULL DEFAULT 0,
    "primeira_falha_em" TIMESTAMPTZ(3) NOT NULL,
    "bloqueado_ate" TIMESTAMPTZ(3),

    CONSTRAINT "tentativa_desconhecida_pkey" PRIMARY KEY ("chave")
);

-- CreateIndex
CREATE UNIQUE INDEX "usuario_email_key" ON "usuario"("email");

-- CreateIndex
CREATE UNIQUE INDEX "token_hash_key" ON "token"("hash");

-- CreateIndex
CREATE INDEX "token_usuario_id_tipo_criado_em_idx" ON "token"("usuario_id", "tipo", "criado_em");

-- CreateIndex
CREATE UNIQUE INDEX "sessao_token_hash_key" ON "sessao"("token_hash");

-- CreateIndex
CREATE INDEX "sessao_usuario_id_idx" ON "sessao"("usuario_id");

-- CreateIndex
CREATE INDEX "atividade_criado_em_idx" ON "atividade"("criado_em");

-- CreateIndex
CREATE INDEX "tentativa_desconhecida_primeira_falha_em_idx" ON "tentativa_desconhecida"("primeira_falha_em");

-- AddForeignKey
ALTER TABLE "usuario" ADD CONSTRAINT "usuario_convidado_por_fkey" FOREIGN KEY ("convidado_por") REFERENCES "usuario"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "token" ADD CONSTRAINT "token_usuario_id_fkey" FOREIGN KEY ("usuario_id") REFERENCES "usuario"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sessao" ADD CONSTRAINT "sessao_usuario_id_fkey" FOREIGN KEY ("usuario_id") REFERENCES "usuario"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "atividade" ADD CONSTRAINT "atividade_usuario_id_fkey" FOREIGN KEY ("usuario_id") REFERENCES "usuario"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Restrições que o Prisma não expressa (provadas por
-- tests/integration/banco/usuarios-e-sessoes.test.ts).

-- usuario: e-mail minúsculo e tamanhos máximos (a aplicação normaliza; o banco garante).
ALTER TABLE "usuario" ADD CONSTRAINT "usuario_email_minusculo" CHECK ("email" IS NULL OR "email" = lower("email"));
ALTER TABLE "usuario" ADD CONSTRAINT "usuario_nome_tamanho" CHECK ("nome" IS NULL OR char_length("nome") <= 120);
ALTER TABLE "usuario" ADD CONSTRAINT "usuario_email_tamanho" CHECK ("email" IS NULL OR char_length("email") <= 254);

-- usuario: excluído não guarda dado pessoal; quem não foi excluído tem nome e e-mail (RN9).
ALTER TABLE "usuario" ADD CONSTRAINT "usuario_dados_conforme_exclusao" CHECK (
  ("situacao" = 'excluido' AND "nome" IS NULL AND "email" IS NULL AND "senha_hash" IS NULL)
  OR ("situacao" <> 'excluido' AND "nome" IS NOT NULL AND "email" IS NOT NULL)
);
ALTER TABLE "usuario" ADD CONSTRAINT "usuario_excluido_em_conforme" CHECK (("situacao" = 'excluido') = ("excluido_em" IS NOT NULL));

-- usuario: convidado ainda não tem senha; ativo e desativado têm.
ALTER TABLE "usuario" ADD CONSTRAINT "usuario_senha_conforme_situacao" CHECK (
  "situacao" = 'excluido' OR (("situacao" = 'convidado') = ("senha_hash" IS NULL))
);

-- token: o e-mail novo só existe na troca de e-mail, minúsculo e curto.
ALTER TABLE "token" ADD CONSTRAINT "token_email_novo_so_na_troca" CHECK ("email_novo" IS NULL OR "tipo" = 'trocar_email');
ALTER TABLE "token" ADD CONSTRAINT "token_email_novo_formato" CHECK (
  "email_novo" IS NULL OR ("email_novo" = lower("email_novo") AND char_length("email_novo") <= 254)
);

-- sessao: só valores curtos de navegador, sistema e IP (nunca o User-Agent bruto).
ALTER TABLE "sessao" ADD CONSTRAINT "sessao_navegador_tamanho" CHECK ("navegador" IS NULL OR char_length("navegador") <= 80);
ALTER TABLE "sessao" ADD CONSTRAINT "sessao_sistema_tamanho" CHECK ("sistema" IS NULL OR char_length("sistema") <= 80);
ALTER TABLE "sessao" ADD CONSTRAINT "sessao_ip_tamanho" CHECK ("ip" IS NULL OR char_length("ip") <= 45);

-- atividade: textos curtos e estruturados.
ALTER TABLE "atividade" ADD CONSTRAINT "atividade_acao_tamanho" CHECK (char_length("acao") <= 60);
ALTER TABLE "atividade" ADD CONSTRAINT "atividade_alvo_tipo_tamanho" CHECK ("alvo_tipo" IS NULL OR char_length("alvo_tipo") <= 30);
ALTER TABLE "atividade" ADD CONSTRAINT "atividade_resumo_tamanho" CHECK ("resumo" IS NULL OR char_length("resumo") <= 200);
ALTER TABLE "atividade" ADD CONSTRAINT "atividade_ip_tamanho" CHECK ("ip" IS NULL OR char_length("ip") <= 45);

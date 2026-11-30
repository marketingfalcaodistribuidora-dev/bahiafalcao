# Condução da spec 002

Diário do orquestrador (`/conduzir`). O "Estado atual" é o que o hook de início de sessão mostra.

## Estado atual

- **Spec:** 002-acesso-e-usuarios (branch `feat/api-acesso`, ainda não enviada ao GitHub)
- **Última etapa:** review-gate do bloco C aprovado na 2ª rodada (30/11/2026); mudanças de regra aprovadas pelo responsável (`f2c2afd`)
- **Próxima etapa:** T014 Matriz e varreduras (com os itens "vindos do review-gate C" e "da 2ª rodada")
- **Esperando o responsável:** nada
- **Alheios (nunca commitar):** `frontend/src/app/links/page.test.tsx`, `frontend/src/lib/seo.test.ts`, `frontend/src/lib/site.ts` (troca do Instagram no site) e `vercel-github-email.txt`
- **Bloqueante antes de qualquer merge:** T015 (limpeza de `tentativa_desconhecida`)
- **Última verificação verde:** `e644a8b` (lint, tipos, 1.157 testes na suíte completa antes; Minha conta e auth reexecutados depois: 229 passando)

## Decisões tomadas pelo orquestrador

| Data | Decisão | Motivo |
|---|---|---|
| 30/11/2026 | Desbloquear com link conta no teto de e-mails com a ação própria `link_de_senha_enviado` | O `resumo` é texto JSON; filtrar por ele seria frágil. Aprovado pelo responsável. |
| 30/11/2026 | `criar-admin` rodado de novo grava o nome novo | Antes de existir um Administrador, é o único jeito de corrigir o nome. Aprovado pelo responsável. |
| 30/11/2026 | Sessão de quem pediu é conferida sob a trava depois do hash (401 `sessao_expirada`) | Fecha a corrida em que a dona troca a senha durante o pedido do atacante. Aprovado (CA3.11b). |

## Diário

| Data | Etapa | Resultado | Commits |
|---|---|---|---|
| 30/11/2026 | Review-gate do bloco C, 1ª rodada | Segurança e qualidade reprovaram (1 Alto cada); corrigidos com os Médios | `f0123a9` a `d520c76` |
| 30/11/2026 | Review-gate do bloco C, 2ª rodada | Os quatro aprovaram; o Médio da corrida de sessão corrigido | `e644a8b`, `7484468` |
| 30/11/2026 | Aprovação do responsável | RN15, CA1.6b, CA1.13, CA5.11, `criar-admin` e CA3.11b aprovados | `f2c2afd` |

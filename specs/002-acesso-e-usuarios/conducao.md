# Condução da spec 002

Diário do orquestrador (`/conduzir`). O "Estado atual" é o que o hook de início de sessão mostra.

## Estado atual

- **Spec:** 002-acesso-e-usuarios (branch `feat/api-acesso`, com cópia no GitHub desde 30/11/2026; sem PR)
- **Última etapa:** T014 Matriz e varreduras concluída e conferida (02/12/2026, `29dd331` a `55864df`)
- **Próxima etapa:** T015 Limpeza periódica (a sessão e o Docker caíram três vezes durante a T014: religar o Docker e pedir ao executor um commit a cada assunto)
- **Esperando o responsável:** aprovar o limite por IP em `PUT /minha-conta/senha` e no pedido de troca de e-mail (fora da RN22, do CA5.3 e do plano). Aprovado: atualizar RN22, CA5.3 e a tabela de rotas do plano. Recusado: desfazer `e1f15a4` e `c476378` nessas rotas, com os testes
- **Alheios (nunca commitar):** nenhum no momento (a troca do Instagram foi para a branch `fix/site-instagram`, local)
- **Bloqueante antes de qualquer merge:** T015 (limpeza de `tentativa_desconhecida`)
- **Última verificação verde:** `55864df` (lint, tipos, 1.424 testes na suíte completa rodada pelo orquestrador; cobertura 98,47% de instruções e 95,02% de ramos)

## Decisões tomadas pelo orquestrador

| Data | Decisão | Motivo |
|---|---|---|
| 30/11/2026 | Desbloquear com link conta no teto de e-mails com a ação própria `link_de_senha_enviado` | O `resumo` é texto JSON; filtrar por ele seria frágil. Aprovado pelo responsável. |
| 30/11/2026 | `criar-admin` rodado de novo grava o nome novo | Antes de existir um Administrador, é o único jeito de corrigir o nome. Aprovado pelo responsável. |
| 30/11/2026 | Sessão de quem pediu é conferida sob a trava depois do hash (401 `sessao_expirada`) | Fecha a corrida em que a dona troca a senha durante o pedido do atacante. Aprovado (CA3.11b). |
| 02/12/2026 | Limite por IP de `PUT /minha-conta` só quando há `emailNovo` | O achado era sobre as rotas que calculam hash; trocar só o nome fica livre. **A aprovar** (o limite em si é regra nova). |
| 02/12/2026 | `criar-admin.ts` e `recuperar-admin.ts` fora da cobertura; cobertura mínima por módulo | São portas de entrada de processo, testadas como processo; o limite global escondia módulos abaixo de 90%. |

## Diário

| Data | Etapa | Resultado | Commits |
|---|---|---|---|
| 30/11/2026 | Review-gate do bloco C, 1ª rodada | Segurança e qualidade reprovaram (1 Alto cada); corrigidos com os Médios | `f0123a9` a `d520c76` |
| 30/11/2026 | Review-gate do bloco C, 2ª rodada | Os quatro aprovaram; o Médio da corrida de sessão corrigido | `e644a8b`, `7484468` |
| 30/11/2026 | Aprovação do responsável | RN15, CA1.6b, CA1.13, CA5.11, `criar-admin` e CA3.11b aprovados | `f2c2afd` |
| 02/12/2026 | T014 Matriz e varreduras | Concluída e conferida: suíte completa verde, nenhum pacote novo. Uma queda do Vitest no Windows (código 3221226505, `prontidao.test.ts`) relatada pelo executor na medição de base, não repetida. Falta aprovar o limite por IP em Minha conta | `29dd331` a `55864df` |

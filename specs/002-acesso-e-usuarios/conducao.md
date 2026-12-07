# Condução da spec 002

Diário do orquestrador (`/conduzir`). O "Estado atual" é o que o hook de início de sessão mostra.

## Estado atual

- **Spec:** 002-acesso-e-usuarios (branch `feat/api-acesso`, com cópia no GitHub desde 30/11/2026; sem PR)
- **Última etapa:** T017 primeira parte (Baixos e documentação) concluída e conferida (05/12/2026, `bc128cc` a `4109f31`); R13 (app futuro na mesma API) registrada em `856c98b`
- **Próxima etapa:** review-gate da fase inteira (desde `f0042ce`), depois a PR com merge automático (R12)
- **Esperando o responsável:** nada (o `cross-spawn` 7.1.2 foi aprovado em 05/12/2026 e instalado em 07/12/2026, `1d6b75d`)
- **Alheios (nunca commitar):** nenhum no momento (a troca do Instagram e a foto do interior da loja entraram na `main` pela PR #2 em 03/12/2026, com merge de administrador autorizado pelo responsável)
- **Regras da `main` desalinhadas:** a proteção exige três verificações do CI da API ("Segurança…", "Qualidade… do site e da API", "API (testes com cobertura)") que o CI da `main` ainda não roda; resolve quando a API entrar na `main`. Até lá, PR do site só entra com merge de administrador, e só com o "sim" do responsável
- **Fim de fase (R12, 04/12/2026):** PR e merge automáticos (seção 6 da skill `conduzir`): review-gate da fase aprovado, CI exigido verde e um `revisor-de-pr` novo, sem memória, aprovando; nunca `--admin`. A PR da Fase 1 traz o CI da API para a `main`, então as três verificações exigidas devem rodar nela
- **Bloqueante antes de qualquer merge:** o review-gate da fase (1ª rodada disparada em 07/12/2026 sobre `f0042ce..8acb17d`; a de 05/12/2026 caiu no limite de uso sem revisar nada)
- **Última verificação verde:** `4109f31` (lint, tipos, formatação, 1.469 testes na suíte completa rodada pelo orquestrador; cobertura 98,58% de instruções e 95,13% de ramos; todos os módulos acima de 90% de ramos)

## Decisões tomadas pelo orquestrador

| Data | Decisão | Motivo |
|---|---|---|
| 30/11/2026 | Desbloquear com link conta no teto de e-mails com a ação própria `link_de_senha_enviado` | O `resumo` é texto JSON; filtrar por ele seria frágil. Aprovado pelo responsável. |
| 30/11/2026 | `criar-admin` rodado de novo grava o nome novo | Antes de existir um Administrador, é o único jeito de corrigir o nome. Aprovado pelo responsável. |
| 30/11/2026 | Sessão de quem pediu é conferida sob a trava depois do hash (401 `sessao_expirada`) | Fecha a corrida em que a dona troca a senha durante o pedido do atacante. Aprovado (CA3.11b). |
| 02/12/2026 | Limite por IP de `PUT /minha-conta` só quando há `emailNovo` | O achado era sobre as rotas que calculam hash; trocar só o nome fica livre. Aprovado pelo responsável em 02/12/2026 (RN22, CA5.3). |
| 02/12/2026 | `criar-admin.ts` e `recuperar-admin.ts` fora da cobertura; cobertura mínima por módulo | São portas de entrada de processo, testadas como processo; o limite global escondia módulos abaixo de 90%. |

## Diário

| Data | Etapa | Resultado | Commits |
|---|---|---|---|
| 30/11/2026 | Review-gate do bloco C, 1ª rodada | Segurança e qualidade reprovaram (1 Alto cada); corrigidos com os Médios | `f0123a9` a `d520c76` |
| 30/11/2026 | Review-gate do bloco C, 2ª rodada | Os quatro aprovaram; o Médio da corrida de sessão corrigido | `e644a8b`, `7484468` |
| 30/11/2026 | Aprovação do responsável | RN15, CA1.6b, CA1.13, CA5.11, `criar-admin` e CA3.11b aprovados | `f2c2afd` |
| 02/12/2026 | T014 Matriz e varreduras | Concluída e conferida: suíte completa verde, nenhum pacote novo. Uma queda do Vitest no Windows (código 3221226505, `prontidao.test.ts`) relatada pelo executor na medição de base, não repetida. Limite por IP em Minha conta aprovado no mesmo dia | `29dd331` a `55864df` |
| 02/12/2026 | T015 Limpeza periódica | Núcleo pronto e conferido; BLOQUEADA na D35. O `63c3159` levou por engano os arquivos da aprovação do limite por IP (o orquestrador os preparou com o executor trabalhando) e já está no GitHub: não reescrever | `63c3159`, `6355e00` |
| 02/12/2026 | Aprovação do responsável | D35 aprovada; a T015 continua | |
| 02/12/2026 | T015 Limpeza periódica | Concluída e conferida: ligada à API, com parada no desligamento e conferência do teto pelo login. A primeira limpeza roda 1 h depois de subir | `73ccca7` a `9fe45ab` |
| 05/12/2026 | T016 Performance | Concluída e conferida. Metas da §5 atendidas com a máquina livre; o 503 em fluxo contínuo (meta do review-gate B) teve p95 acima de 100 ms numa de seis rodadas e cauda de ~2 s (desenho da fila de 8 com prazo de 2 s). VPS e container PENDENTES. O limite de uso da conta interrompeu o executor quatro vezes | `f6669d9` a `c40b51f` |
| 05/12/2026 | T017 primeira parte | Concluída e conferida: Baixos dos review-gates (5 vistos vermelhos novos e 1 por mutação), documentação, D36 (🟡, segue com o 409). O `npm audit` acusa crítico em `cross-spawn` 7.0.6 (dev, via `eslint`): parada de pacote | `bc128cc` a `4109f31` |
| 05/12/2026 | Decisão do responsável | App futuro na mesma API, foco no web agora (R13) | `856c98b` |
| 05/12/2026 | Aprovação do responsável | Atualização do `cross-spawn` para 7.1.2, quando completasse 7 dias | |
| 07/12/2026 | Pacote | `cross-spawn` 7.0.6 → 7.1.2 com o `/dependency-check` (8 dias, mesmo mantenedor, sem scripts, `check-lock` limpo); `npm audit --audit-level=high` verde, assinaturas verificadas, lint e 759 unitários verdes | `1d6b75d`, `8acb17d` |

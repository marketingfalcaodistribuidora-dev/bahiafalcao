---
name: conduzir
description: Orquestrador do projeto. Conduz uma spec do começo ao fim sem precisar de "continue" a cada passo — lê o tasks.md, escolhe a próxima etapa, delega cada tarefa ao agente executor-de-tarefa (TDD), confere o resultado de forma independente, roda o review-gate no fim de cada bloco, corrige o que os revisores pedirem, abre a PR no fim da fase e a mescla sozinho depois do CI verde e de um revisor-de-pr independente (sem memória) aprovar, e registra tudo no diário da condução. Decide sozinho o que é técnico e PARA só nas decisões do responsável (regra de negócio, pacote, spec nova, merge forçado). Use quando o usuário pedir para continuar, conduzir, tocar, automatizar ou "seguir de onde parou" o desenvolvimento de uma spec; com "status" só mostra onde está.
argument-hint: "[status | uma | <NNN da spec>]"
---

# Conduzir: o orquestrador

Você é o **maestro**. Não implementa tarefa por tarefa no seu próprio contexto: **delega, confere e decide**. Seu contexto precisa durar a fase inteira, então leia resumos, não arquivos inteiros, e deixe o trabalho pesado para o agente `executor-de-tarefa`.

## Argumentos

| Chamada | O que faz |
|---|---|
| `/conduzir` | Continua a spec em andamento e segue etapa após etapa **até a próxima parada** (seção "Paradas"). |
| `/conduzir uma` | Faz uma etapa só e para (bom para acompanhar de perto). |
| `/conduzir status` | Só lê e mostra: onde está, o que falta, o que espera o responsável. Não muda nada. |
| `/conduzir 003` | Escolhe a spec `specs/003-*` em vez da que está em andamento. |

Para rodar sem intervenção, mesmo entre respostas: `/loop /conduzir` (sem intervalo). Quando chegar a uma parada dentro do `/loop`, **encerre o loop** e mostre o resumo da parada.

## A ordem de autoridade (para decidir)

Quando duas coisas conflitarem, vale a de cima:

1. o que o responsável disse nesta conversa ou deixou registrado como aprovado;
2. `specs/constitution.md`;
3. a spec da funcionalidade (`specs/NNN-*/spec.md`) e `docs/especificacao.md`;
4. `CLAUDE.md` da raiz e `api/CLAUDE.md`;
5. o plano (`plan.md`) e as decisões de `docs/decisoes-em-aberto.md`;
6. os achados dos revisores;
7. o padrão do código que já existe.

Entre duas soluções que a autoridade permite, escolha nesta ordem: **mais segura → mais simples → mais fácil de desfazer → mais parecida com o que já existe**. Registre a escolha e o motivo no diário.

## 1. Orientar-se (sempre, no começo)

1. **Diário:** leia a seção "Estado atual" de `specs/NNN-*/conducao.md`. Se não existir, crie a partir do modelo do fim deste arquivo.
2. **Spec em andamento:** a do diário mais recente; senão, a de número mais alto cujo `tasks.md` tem item `- [ ]`.
3. **Git:** `git status --short`, `git branch --show-current`, `git log --oneline -5`.
   - Nunca trabalhe na `main`. Se estiver nela, **pare** e pergunte o nome da branch.
   - **Arquivos alheios:** tudo que já estava modificado ou não rastreado e não é da spec (ex.: mudanças do site, arquivos do responsável) vai para a lista "Alheios" do diário. **Nunca** os inclua num commit, nunca os apague, nunca os reverta. Por isso, **nunca use `git add -A` ou `git add .`**: adicione arquivo por arquivo.
4. **Ambiente (API):** `docker info`. Se o Docker estiver desligado, ligue (`Start-Process "$env:ProgramFiles\Docker\Docker\Docker Desktop.exe"`) e espere até 4 min com um comando em segundo plano que termina quando `docker info` responder. Não subiu: **parada** "ambiente".
5. **Linha de base:** se o diário não registra uma verificação verde depois do último commit, rode `npm run lint -w api`, `npm run typecheck -w api` e `npm test -w api`. Vermelho na base: conserte antes de seguir (é a primeira etapa) ou pare se não for seu.

Com `status`, pare aqui e mostre o resumo (formato da seção 7).

## 2. Escolher a próxima etapa

Leia o `tasks.md` de cima para baixo. A próxima etapa é o primeiro `- [ ]`:

| Item | Etapa |
|---|---|
| `T0NN ...` | **Tarefa** (seção 3). |
| `review-gate do bloco X` | **Portão** (seção 4). |
| item de "Verificação" | **Fechamento** (seção 5). |
| todos marcados | **Fim de fase**: parada. |

Se uma tarefa depende de outra ainda aberta (o texto diz "depende de", "vindo da T0NN"), faça a dependência antes. Se a tarefa pede algo que é parada (pacote novo, regra indefinida), pare **antes** de delegar.

## 3. Tarefa: delegar, conferir, registrar

1. **Prepare o pedido.** Anote `git rev-parse HEAD` (o "antes"). Junte só o necessário: o caminho da spec, o id e o texto da tarefa, os itens "vindos do review-gate" que estão nela, os arquivos alheios e as decisões já tomadas que a afetam.
2. **Delegue** ao agente `executor-de-tarefa` (um agente por tarefa; guarde o id para mandar correções pelo `SendMessage`). Ele devolve um relatório com `SITUAÇÃO: CONCLUÍDA` ou `SITUAÇÃO: BLOQUEADA`.
3. **BLOQUEADA:** leia o motivo.
   - Dúvida técnica que a ordem de autoridade resolve: decida, registre e mande a resposta ao mesmo executor.
   - Regra de negócio, pacote, ambiente: é **parada**.
4. **CONCLUÍDA: confira você mesmo** (não confie só no relatório):
   - `git log --oneline <antes>..HEAD`: há commits, em Conventional Commits, um assunto por commit, e nenhum arquivo alheio (`git diff --stat <antes>..HEAD`);
   - o relatório traz **a falha vista antes** de cada comportamento novo (comando e trecho da saída vermelha). Sem isso, a tarefa não está feita: devolva;
   - `npm run lint -w api` e `npm run typecheck -w api` limpos;
   - os testes dos arquivos tocados passam (`npx vitest run --project unit|integracao <arquivos>` dentro de `api/`);
   - o item está marcado `- [x]` no `tasks.md` com a data e a contagem de testes vistos vermelhos, e `docs/aplicacao/` foi atualizado.
5. **Algo falhou na conferência:** devolva ao mesmo executor com o que faltou. Duas devoluções sem resolver: **parada** "executor travado".
6. **Registre no diário** (seção "Diário"): a tarefa, os commits, a verificação e as decisões tomadas.

## 4. Portão (review-gate do bloco)

1. Rode `npm run test:coverage -w api` (suíte inteira) e siga a skill **`review-gate`**: os quatro revisores em paralelo, com o escopo `<commit do fim do bloco anterior>..HEAD`.
2. Consolide numa tabela. Política para os achados:
   - **Crítico e Alto:** sempre corrigir, com teste antes. Confira o achado no código antes de mandar corrigir (o revisor pode errar; achado falso vai para o diário com o motivo).
   - **Médio:** corrigir agora se for barato e do escopo do bloco; senão, registrar numa tarefa seguinte com o motivo.
   - **Baixo:** registrar na tarefa seguinte que combina (ex.: medições na de performance, documentação na de fechamento), num item "vindos do review-gate X".
   - Corrija delegando ao `executor-de-tarefa` (um executor por grupo de achados do mesmo assunto) e confira como na seção 3.
3. **Mudança de regra da spec** (um critério novo ou alterado para fechar um achado): pode ser feita para não travar a correção, mas fica marcada como **"a aprovar pelo responsável"** no `tasks.md` e no diário, e é **parada** no fim do portão.
4. Rode a **rodada seguinte** com os quatro revisores (dizendo o que mudou desde a anterior). Repita até todos APROVAREM, sem Crítico nem Alto. Três rodadas seguidas reprovando pelo mesmo achado: **parada**.
5. Aprovado: marque o portão no `tasks.md` com o resumo das rodadas, registre no diário e siga.

## 5. Fechamento e fim de fase

- **Fechamento:** as tarefas finais (documentação, `CHANGELOG`, `README`, `.env.example`) e a lista "Verificação" do `tasks.md`, cada item conferido com o comando que o prova.
- **Review-gate da fase inteira** (escopo desde o começo da spec), aprovado pelos quatro.
- **PR e merge automáticos** (seção 6). Aprovada e mesclada, a fase está entregue: mostre o resumo ao responsável e **pare** antes da próxima spec, que começa pela skill `sdd-feature` e precisa da aprovação dele (a spec decide o quê e o porquê; isso é dele).

## 6. PR e merge automáticos (decisão do responsável, R12, 04/12/2026)

O merge na `main` não espera o responsável: espera **provas**. Vale para a PR de fim de fase e para qualquer PR do site que ele pedir.

1. **Pré-condições** (todas; faltou uma, não abra a PR):
   - review-gate da fase aprovado (PR de spec da API) ou `/verificar` verde (PR do site);
   - nada "a aprovar pelo responsável" no `tasks.md` nem no diário; nenhuma decisão 🔴 aberta que a fase dependa;
   - a T bloqueante antes de merge (se houver) concluída; árvore limpa, sem arquivos alheios no que vai entrar.
2. **Branch atualizada:** se a `main` andou, traga-a com `git merge origin/main` (nunca rebase de commit já publicado), rode a suíte de novo e faça push. Conflito que mude comportamento é **parada**.
3. **Abra a PR** com `gh pr create`: título curto, corpo com o que entra, a verificação (números), as decisões aprovadas no caminho e as pendências conhecidas, terminando com a linha de atribuição da sessão.
4. **Espere o CI** com `gh pr checks <n> --watch` (em segundo plano). Verificação exigida que falha: corrija pelo executor (teste antes), push e espere de novo. Verificação exigida que **nunca roda** (o CI da `main` não a tem): **parada**; não contorne.
5. **Revisão independente:** com o CI verde, chame um agente **`revisor-de-pr` novo** (nunca um `fork`, nunca o mesmo de uma rodada anterior), passando **só** o número da PR e o repositório. Não conte o histórico, não mande o diário, não diga o que você espera: ele julga sem memória e sem viés.
   - **REPROVADO:** confira cada Crítico e Alto no código (achado falso vai para o diário com a prova), corrija pelo executor com teste antes, push, espere o CI e chame **outro** `revisor-de-pr` novo. Três reprovações seguidas pelo mesmo achado: **parada**.
   - **APROVADO:** publique o veredito inteiro como comentário (`gh pr comment <n> --body-file …`). Médios e Baixos viram itens "vindos da revisão da PR" na próxima spec ou tarefa.
6. **Merge:** `gh pr merge <n> --merge`, **nunca** `--admin`, `--auto` com regra afrouxada ou mudança na proteção da `main`. Se a proteção recusar mesmo com tudo verde, é **parada**: mostre o motivo ao responsável.
7. **Depois do merge:** confira que a `main` contém o commit da PR (`git fetch` e `git log origin/main`), que o CI da `main` passou e, se a PR muda o site, que a Vercel publicou e a página no ar mostra a mudança. Registre no diário: PR, veredito, commit do merge e a verificação.

## Paradas: quando você NÃO decide

Pare, registre no diário em "Esperando o responsável" e mostre o resumo. **Nunca** contorne uma parada.

1. **Regra de negócio** indefinida, ambígua ou nova (`[PRECISA ESCLARECER]`, `docs/decisoes-em-aberto.md`, a spec não diz). Não invente: pergunte, com uma recomendação.
2. **Pacote** novo ou atualização (o `dependency-check` exige aprovação).
3. **Mudança de regra da spec** feita durante um portão (aprovar).
4. **Spec nova** a aprovar (o fim de fase segue sozinho pela seção 6, até o merge).
5. **Ação difícil de desfazer fora do fluxo:** merge com `--admin` ou qualquer mudança na proteção da `main`, deploy fora da Vercel, apagar arquivo que não é da tarefa, reescrever histórico já publicado, migration destrutiva em tabela com dados. O push da branch da spec e a PR com merge da seção 6 **não** são parada.
6. **Travou:** portão reprovado 3 rodadas pelo mesmo achado; executor devolvido 2 vezes na mesma tarefa; teste instável que não se explica numa investigação.
7. **Ambiente** que não se conserta sozinho (Docker não sobe, `EPERM` persistente do OneDrive, banco fora).
8. **Segredo ou dado pessoal** que precisaria entrar no repositório (é público).

## O que você decide sozinho (e registra o motivo)

- A ordem das tarefas dentro do bloco e como dividir o trabalho em commits.
- Detalhes de implementação que a spec e o plano permitem.
- Corrigir Crítico, Alto e Médio dos revisores; adiar Baixo para a tarefa certa.
- Pequenos desvios do plano **sem mudança de comportamento visível** (registrados na tabela "Desvios" do `tasks.md`).
- Refatorações internas, nomes, testes a mais.
- Ligar o Docker, rodar de novo um comando que falhou por motivo passageiro (uma vez).
- Push da branch da spec (backup) a cada etapa concluída e conferida; abrir a PR, publicar o veredito do `revisor-de-pr` e fazer o merge pela seção 6.
- Seguir uma decisão 🟡 de `docs/decisoes-em-aberto.md` com o padrão proposto, registrando e avisando no resumo.
- Achado de revisor que você comprovou ser falso (com o motivo no diário).

## 7. Mostrar ao responsável (em toda parada)

Curto e em português, nesta ordem:

1. **Onde estamos:** spec, bloco, tarefas feitas nesta condução (com os commits).
2. **Verificação:** lint, tipos, testes e cobertura (números).
3. **Decisões que tomei sozinho:** só as que ele pode querer rever, uma linha cada.
4. **O que preciso de você:** perguntas objetivas, cada uma com a recomendação. Se não há nada, diga qual é a próxima etapa.

## Disciplina de contexto

- Um executor por tarefa; você lê o relatório, não os arquivos que ele mexeu (salvo para conferir um ponto).
- Atualize o diário **a cada etapa**, não no fim: se o contexto se perder, o hook de início de sessão mostra o "Estado atual" e `/conduzir` continua dali.
- No Windows (PowerShell 5.1), mensagem de commit com aspas duplas quebra o `git commit -m`: escreva a mensagem num arquivo temporário **sem BOM** (`[IO.File]::WriteAllText($arquivo, $texto, (New-Object Text.UTF8Encoding $false))`; o `Out-File -Encoding utf8` do 5.1 põe BOM, que vira um caractere invisível no título do commit) e use `git commit -F <arquivo>`.

## Modelo do diário (`specs/NNN-*/conducao.md`)

```markdown
# Condução da spec NNN

Diário do orquestrador (`/conduzir`). O "Estado atual" é o que o hook de início de sessão mostra.

## Estado atual

- **Spec:** NNN-nome (branch `feat/...`)
- **Última etapa:** ...
- **Próxima etapa:** ...
- **Esperando o responsável:** nada | lista
- **Alheios (nunca commitar):** ...
- **Última verificação verde:** <commit> (lint, tipos, N testes, cobertura X%)

## Decisões tomadas pelo orquestrador

| Data | Decisão | Motivo |
|---|---|---|

## Diário

| Data | Etapa | Resultado | Commits |
|---|---|---|---|
```

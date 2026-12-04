# Orquestrador do desenvolvimento (`/conduzir`)

## O que é

Um jeito de tocar uma spec do começo ao fim, até o merge na `main`, sem precisar dizer "continue" a cada passo. São cinco peças:

| Peça | Onde | Papel |
|---|---|---|
| Skill `conduzir` | `.claude/skills/conduzir/SKILL.md` | O maestro: lê o `tasks.md`, escolhe a próxima etapa, delega, confere, roda o review-gate por bloco e decide o que é técnico. |
| Agente `executor-de-tarefa` | `.claude/agents/executor-de-tarefa.md` | Faz **uma** tarefa inteira com TDD (teste vermelho, código, refatoração, `tasks.md`, docs e commits) e devolve um relatório. |
| Agente `revisor-de-pr` | `.claude/agents/revisor-de-pr.md` | Revisa a PR antes do merge **sem memória da conversa**: lê só a PR, o CI e as regras, e devolve APROVADO ou REPROVADO. Um novo a cada rodada; somente leitura. |
| Diário `conducao.md` | `specs/NNN-*/conducao.md` | Estado atual, decisões tomadas sozinho, o que espera o responsável e o histórico das etapas. |
| Hook `SessionStart` | `.claude/hooks/estado-da-conducao.mjs` | No começo de toda sessão (e depois de compactar o contexto), mostra o "Estado atual" do diário mais recente. |

## Como usar

| Comando | Efeito |
|---|---|
| `/conduzir` | Segue da próxima etapa até a próxima parada. |
| `/conduzir uma` | Uma etapa só. |
| `/conduzir status` | Só mostra onde está e o que falta. |
| `/loop /conduzir` | Roda sem parar entre respostas, até uma parada. |

## Como decide

- **Sozinho:** ordem das tarefas, detalhes de implementação que a spec permite, corrigir Crítico, Alto e Médio dos revisores, adiar Baixo para a tarefa certa, refatorações, ligar o Docker, seguir decisões 🟡 com o padrão proposto, push da branch da spec e **PR com merge** no fim da fase. Cada decisão vai para o diário com o motivo.
- **Merge sem o responsável, mas com provas (R12):** review-gate da fase aprovado, CI exigido verde e um `revisor-de-pr` novo e sem memória aprovando. Reprovou: corrige com teste antes e chama outro revisor novo. Nunca `--admin` nem mudança na proteção da `main`.
- **Para e pergunta:** regra de negócio indefinida ou nova, pacote novo, mudança de regra feita num review-gate, spec nova, merge forçado ou mudança na proteção da `main`, qualquer coisa difícil de desfazer fora desse fluxo, trabalho travado (3 rodadas de review pelo mesmo achado, 2 devoluções da mesma tarefa), ambiente quebrado, segredo ou dado pessoal.
- Ordem de autoridade: o responsável → constituição → spec → `CLAUDE.md` → plano e decisões → revisores → código existente. Entre opções permitidas: a mais segura, depois a mais simples, a mais fácil de desfazer e a mais parecida com o que já existe.

## Por que assim

- **Um executor por tarefa** mantém o contexto do maestro pequeno: ele lê relatórios, não arquivos inteiros, e aguenta uma fase inteira.
- **O maestro confere de forma independente** (commits, falha vista antes, lint, tipos e testes dos arquivos tocados): o relatório do executor não basta.
- **O diário e o hook** resolvem a perda de contexto entre sessões: a sessão nova já começa sabendo onde parou.
- **Os portões de qualidade continuam os mesmos** (SDD, TDD, review-gate por bloco e da fase, CI exigido): o orquestrador automatiza o caminho entre eles, não os pula. A aprovação humana do fim de fase deu lugar a uma revisão independente (R12).
- **Revisor sem memória:** quem conduziu a fase sabe a história e tende a aprovar o que já conhece. O `revisor-de-pr` é sempre um agente novo, que não recebe o diário, os relatórios anteriores nem o que se espera dele: julga só pelo que está na PR e nas regras.

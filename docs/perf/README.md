# Medições de performance da API

Cada medição tem um registro aqui, com o método, a máquina, as versões, o número de rodadas, os resultados resumidos (com a variação entre as rodadas) e os `EXPLAIN (ANALYZE, BUFFERS)` que importam. O JSON bruto de cada rodada fica fora do repositório (pasta `PERF_SAIDA`); o resumo é escrito à mão a partir dele, sem caminho da máquina, nome de usuário nem dado real.

| Registro | O quê |
|---|---|
| [2026-12-04-acesso.md](2026-12-04-acesso.md) | Spec 002, T016: autenticação, login, fila de hash, lista de usuários, limpeza e travas |
| [2026-12-04-acesso-explain.md](2026-12-04-acesso-explain.md) | Spec 002, T016: os planos das consultas de acesso |

## Como medir

```
npm run test:perf -w api -- tests/perf/<arquivo>.perf.ts
```

Variáveis (todas opcionais):

| Variável | Padrão | O que faz |
|---|---|---|
| `PERF_CPUS` | `todas` | CPUs do processo da API: `1` (a CPU lógica 2), `2` (as CPUs lógicas 2 e 4, dois núcleos físicos) ou `todas` |
| `PERF_RODADAS` | 3 | Quantas vezes cada medição se repete |
| `PERF_DURACAO_MS` / `PERF_AQUECIMENTO_MS` | 30000 / 5000 | Duração medida e aquecimento (não contado) de cada carga |
| `PERF_SAIDA` | pasta temporária do sistema | Onde fica o JSON bruto |

Precisa do Docker ligado. Não roda no CI (a máquina compartilhada varia).

## Método

- **Dois processos** (spec 000, plano §7; decisão D20): a API **compilada** (`dist/`) roda num processo filho, que só carrega a API depois de o medidor fixar as CPUs dele (afinidade do Windows, pelo PowerShell). O medidor, no processo do Vitest, fica nas CPUs lógicas 8 a 15, para não disputar com a API limitada. O processo filho nasce com as CPUs do pai, por isso "todas" também é fixada.
- **Carga:** `http.Agent` com keep-alive, uma conexão por "usuário" em laço fechado (cada um manda o próximo pedido quando o anterior volta), aquecimento de 5 s e 30 s medidos; ou rajadas (todos juntos) e fluxos abertos (N pedidos por segundo, sem esperar a resposta, como um ataque). Latência de ponta a ponta no cliente, com `perf_hooks.createHistogram`.
- **Dentro da API:** atraso do laço de eventos (`monitorEventLoopDelay`, resolução de 10 ms: o p50 perto de 10 ms é o próprio intervalo, e o valor inclui essa espera), tempo de cada `crypto.argon2` (a função é embrulhada antes de a API carregar) e uso de CPU (1,0 = uma CPU inteira).
- **Banco descartável:** cada arquivo sobe o próprio PostgreSQL pelo Testcontainers, com a imagem fixada por digest, o initdb e as configurações do `api/docker-compose.yml` e a gravação em disco **ligada** (ao contrário dos testes de integração). Usuário `perf`, banco `falcao_perf`, `pg_stat_statements` no schema `medicao`. Nunca toca no banco de desenvolvimento.
- **Consultas:** `pg_stat_statements` conta os comandos que a API mandou em cada cena (zerado antes). Os planos vêm do `auto_explain` (ANALYZE, BUFFERS, sem os valores dos parâmetros na linha de parâmetros), com o SQL **exato** que a API manda: sob carga, 1 em cada 1.000 consultas; nas funções dos repositórios e na limpeza, todas.
- **Rotas só da medição** (registradas pelo processo de medição, nunca existem na API): `/perf/publica` (sem banco), `/perf/publica-banco` (`SELECT 1` pelo pool público), `/perf/comprimida` (gzip de 64 KB, que usa o pool de threads como o hash) e `/perf/autenticada` (só a autenticação, papel "logado").
- **Ambiente da API:** `NODE_ENV=development`, `LIMITE_IGNORAR_IPS=127.0.0.1` (o limite geral e o limite por IP não entram na conta), `UV_THREADPOOL_SIZE=8` (salvo onde se compara), teto de 10 hashes por segundo (salvo onde dito), e-mail num falso Mailpit local.

## Ressalvas que valem para toda medição local

- **Windows, não Linux.** A produção é uma VPS Linux. O PostgreSQL roda dentro da máquina virtual do Docker Desktop (WSL2) e a API fala com ele pela porta encaminhada do Docker, que soma latência a cada ida ao banco. Os números locais servem para comparar variantes entre si e achar gargalos; a meta vale na VPS.
- **CPUs:** a máquina tem núcleos de desempenho (com dois fios cada) e de eficiência. "1 CPU" e "2 CPUs" usam núcleos de desempenho físicos diferentes; uma vCPU de VPS costuma ser um fio de um núcleo, mais lento.
- **Ruído:** registre outros programas abertos e a carga da CPU no início de cada rodada.

## Modelo de registro

Data, commit, CPU, sistema, versões do Node e do PostgreSQL, configuração do PostgreSQL que pesa (memória, `random_page_cost`, `jit`, `fsync`), ferramenta, concorrência, duração, aquecimento, número de rodadas, resultados com a variação e a lista do que **não** foi medido, com o motivo.

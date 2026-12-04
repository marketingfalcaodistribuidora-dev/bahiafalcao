# Plano 002: Acesso e usuários (Fase 1 da API do catálogo)

- **Spec:** [spec.md](./spec.md) (falta a aprovação do responsável)
- **Status:** Aprovado em 24/11/2026 (2ª rodada dos revisores de segurança e de performance: aprovado, sem Crítico nem Alto; Médios e Baixos incorporados)

## 1. Abordagem

Cinco peças novas, em camadas (`routes` → `service` → `repository`, com Clock, EmailSender e repositórios injetados):

1. **Núcleo de credenciais:** senhas (Argon2id) com fila limitada, tokens e o `EmailSender` com fila de envio.
2. **Sessões e acesso:** sessão em cookie, CSRF, e a troca da regra "tudo que não é público dá 401" (spec 000, RN5) pela conferência real da sessão e do papel, dentro do plugin `acesso` que já existe.
3. **Contas:** login com bloqueio, convite, "esqueci a senha", usuários e Minha conta.
4. **Registro:** `atividade` (na mesma transação da ação) e o **log de segurança** separado.
5. **Comandos de instalação:** `criar-admin` e `recuperar-admin`.

**Ordem das verificações em toda rota** (CA3.12): sessão (401) → papel (403) → `Origin` e token CSRF (403) → corpo (400) → regra de negócio.

### Decisões técnicas, com as alternativas descartadas

| Decisão | Por quê | Descartado |
|---|---|---|
| **Argon2id com o `crypto.argon2` nativo do Node 26** (64 MiB, 3 passes, 1 thread; ~105 ms por hash, medido em 24/11/2026). Acima do mínimo do OWASP (19 MiB, 2 passes, 1 thread; medido: ~20 ms, fraco demais) e a segunda opção da RFC 9106 para pouca memória. | **Zero pacote novo**, sem script de instalação nem binário nativo de terceiros, e roda no pool de threads. | O pacote `argon2` (binário nativo, mais superfície na cadeia de suprimentos); bcrypt. |
| **Trabalho de hash com teto** (RN28): uma **permissão por hash**, liberada num `finally`, **nunca aninhada** (trocar a senha pega, solta e pega de novo); concorrência `max(1, min(2, CPUs − 1))`; **fila de no máximo 8** esperando, por **no máximo 2 s**; passou disso, **503 `indisponivel` com `Retry-After` sem calcular o hash**. Mais um **teto global** de `LIMITE_HASHES_POR_SEGUNDO` (10) nas rotas que calculam hash, além do limite por IP. `UV_THREADPOOL_SIZE=8` no ambiente de execução (`api/.env`, lido pelo `--env-file` antes do primeiro uso do pool). O boot avisa no log se a variável faltar (também em `npm run dev`). | Medido pelo revisor com 1 CPU: 5 hashes levam 525 ms, ~9 hashes por segundo. Sem teto, um bando de IPs ocupa a fila, o login legítimo fica preso até os 30 s e o hash disputa CPU com o catálogo. 2 permissões × 64 MiB = 128 MiB de pico. | Semáforo sem fila limitada; um teto só por IP (bando de IPs passa). |
| **Nunca há conexão do banco aberta durante hash, e-mail ou `fetch`.** Hash e envio acontecem antes ou depois da transação, e dentro dela só vai `tx` (nunca o cliente global). | O pool de administração tem 5 conexões; uma trava de transação com hash dentro derrubaria o resto (CA4.9). | Hash dentro da transação. |
| **Hash falso** (mesmos parâmetros, recalculado se os parâmetros mudarem) em **todo** caminho que responde 401, 403 ou sucesso sem hash válido: e-mail inexistente, convidado, excluído (senha nula). A resposta 423 de conta bloqueada sai **sem calcular hash**, igual para e-mail que existe e que não existe. | Iguala o tempo do login em todos os casos (RN24, CA7.1). | Esperar um tempo fixo no login. |
| **Ordem do login** (RN12): 1) bloqueio (423 da sexta tentativa em diante, igual para inexistente); 2) senha (401 nas cinco primeiras erradas); 3) situação desativada (403, só com a senha certa). **A tentativa é reservada antes do hash** (`UPDATE … SET tentativas_falhas = tentativas_falhas + 1 … RETURNING`) e zerada se a senha estiver certa. | Fixa o que cada tentativa devolve e impede que oito logins em paralelo ganhem oito palpites (no máximo cinco senhas são avaliadas). | Ler o bloqueio e contar só depois do hash. |
| **Sessão por token opaco** de 256 bits no cookie `__Host-sessao`; o banco guarda só o SHA-256. `expira_em = min(agora + janela, limite_em)` (invariante: nunca passa do teto de 90 dias). Cookie de sessão comum no caso normal e com `Max-Age` igual ao que resta no "Manter conectado". | Revogar = apagar a linha. | JWT (não se revoga na hora). |
| **A transação do login começa travando a linha do usuário** (`SELECT … FROM usuario WHERE id = $1 AND situacao = 'ativo' FOR SHARE`), e só então insere a sessão, apaga a do cookie antigo e gera token novo. | `FOR SHARE` conflita com o `UPDATE` de uma desativação ainda não confirmada e, ao esperar, reavalia a condição: nenhuma sessão nasce para conta desativada (CA4.10); evita fixação de sessão (CA7.5). Um `INSERT … SELECT` sem trava deixava a sessão nascer no meio da desativação. | Só `INSERT … SELECT … WHERE situacao = 'ativo'` (não espera a trava). |
| **Subchaves por uso:** do `SEGREDO_DA_APLICACAO` (32 bytes em base64) saem `HMAC(segredo, "csrf")` e `HMAC(segredo, "email")`. Em produção, o valor de exemplo do `.env.example` é recusado. Trocar o segredo derruba os tokens CSRF (o front rebusca em `GET /minha-conta`) e zera os contadores de `tentativa_desconhecida`. | Uma chave não serve dois usos. | Uma chave só. |
| **CSRF sem pacote.** Rotas **públicas** de escrita: só `Origin` e `Content-Type: application/json`. Rotas **autenticadas** de escrita: `Origin` **e** `x-csrf-token` = `HMAC(subchave csrf, id da sessão)`, comparado com `timingSafeEqual`. `Origin` ausente só passa se o `Referer`, lido como endereço (nunca `startsWith`), tiver exatamente a origem permitida; `null`, prefixo, sufixo, outro esquema ou outra porta são recusados. `ORIGENS_DA_ADMIN` tem de ser subconjunto de `CORS_ORIGENS` quando esta não é vazia. | Dá para devolver o token a qualquer momento (`GET /minha-conta`) sem guardá-lo; vale só para aquela sessão. O login não tem sessão, então só a `Origin` o protege. | `@fastify/csrf-protection`. |
| **E-mail por HTTP com `fetch`** (Resend em produção, Mailpit local, memória nos testes), atrás da interface `EmailSender`. Sempre `AbortSignal.timeout(5000)` e `res.body?.cancel()`. Os e-mails são de **texto puro**, o nome nunca vai no assunto, e o convite aceita só e-mail em ASCII. | **Zero pacote novo** (R8). O Mailpit tem `POST /api/v1/send` (documentação conferida; a T005 confirma contra o Mailpit real). | Cliente SMTP; SDK do Resend; HTML com o nome da pessoa. |
| **Fila de tarefas em segundo plano** (duas faixas: **avisos de segurança e envio de convite**, no máximo 100 pendentes, e **trabalho do "esqueci a senha"**, no máximo 20; tarefas que usam o banco com concorrência 2 e envio de e-mail com concorrência 5; cheia: descarta, grava `atividade` (`aviso_descartado`) se era aviso de segurança e registra no log de segurança de forma **amostrada**; toda promessa solta tem `.catch`; o desligamento espera a fila esvaziar, com prazo). **Risco aceito (D33):** a fila vive em memória e perde o que estava pendente num reinício. No trabalho do "esqueci a senha", contar e inserir o token é uma instrução só (ou trava por pessoa), para 10 pedidos simultâneos gerarem no máximo 3 e-mails. Usada nos avisos (bloqueio, senha alterada, troca de e-mail) e **em todo o trabalho do "esqueci a senha"** (consulta, token, e-mail), depois de responder 202. | Resolve o canal de tempo do "esqueci a senha" (a resposta sai antes de qualquer trabalho, sem piso de tempo) e impede acúmulo de `fetch` pendente. | Piso de 300 ms (vaza sob contenção do pool). |
| **Convite:** o `link` (com `#token=`) vai na resposta ao Administrador **só uma vez**, e a exibição grava `convite_link_exibido` em `atividade` (sem o link). O envio do e-mail do convite **é aguardado**, fora da transação, com o tempo limite, para devolver `emailEnviado`. | O fragmento `#token=` não vai para servidor, log nem `Referer`. | Token na query string. |
| **Tokens:** invalidar **marcando** (`invalidado_em`), nunca apagando, até vencer; contar pedidos por `criado_em` na última hora (`LINK_SENHA` por pessoa, 3 por hora). Consumir = um único `UPDATE … WHERE hash = $1 AND tipo = $2 AND usado_em IS NULL AND invalidado_em IS NULL AND expira_em > $agora AND EXISTS (usuário no estado esperado: convidado para o convite, ativo para redefinir e trocar e-mail)`, na mesma transação que grava a senha e cria a sessão. Antes do `UPDATE`, uma **consulta barata** confirma que o link existe e a **senha já foi validada** (regras), para a senha fraca não queimar o link e para link falso não calcular hash (CA5.9). Redefinir ou trocar a senha invalida os outros `redefinir_senha` e o `trocar_email` pendente (review-gate C); confirmar troca de e-mail invalida todos os pendentes; só um `trocar_email` pendente por pessoa. **Desativar invalida todos os tokens e apaga as sessões; excluir apaga os tokens (com `email_novo`) e as sessões; tudo na mesma transação.** **Ordem de travas, sempre a mesma:** trava de administradores **ou** trava de envios de quem dispara e-mail (`pg_advisory_xact_lock(2, …)`: convidar, reenviar, desbloquear com link, pedir troca de e-mail; nunca as duas na mesma transação, nunca duas de envios) → linha do `usuario` → linhas de `token` e `sessao`. Aceitar e redefinir leem o `usuario_id` do token sem travar, travam o usuário (`SELECT … FOR NO KEY UPDATE`) e só então fazem o `UPDATE` do token e gravam a senha e a sessão (sem isso, aceitar e desativar ao mesmo tempo podem se travar um ao outro). `40P01` e `55P03` viram 503 `indisponivel`. **A consulta que autentica cada requisição exige `usuario.situacao = 'ativo'`** (defesa em profundidade) e **reativar apaga as sessões**. | Corrige as falhas A1 e M1 da revisão: link de desativado não entra, e o limite de 3 por hora conta de verdade. | Apagar o token ao reenviar; validar o estado só no `INSERT` da sessão. |
| **Último Administrador ativo protegido por uma trava de transação** (`pg_advisory_xact_lock` de chave fixa) pedida **antes de qualquer trava de linha** em tudo que muda o conjunto de administradores (desativar, excluir, rebaixar); `SET LOCAL lock_timeout = '3s'` (vira 503 `indisponivel`). | Dois pedidos se enfileiram, e o segundo vê o resultado do primeiro (CA4.1); a trava vem primeiro para não formar ciclo de espera (CA4.9). | Só `SELECT … FOR UPDATE`; `SERIALIZABLE`. |
| **Bloqueio por e-mail também para e-mail inexistente**, na tabela `tentativa_desconhecida`, com chave = `HMAC(subchave "email", e-mail normalizado)` (um hash simples se deixaria testar por dicionário num vazamento). Se passar de 200 mil linhas (conferido por estimativa do catálogo a cada 1.000 inserções, nunca por `count(*)`), apaga já os vencidos e alerta no log de segurança; **nunca para de criar linha**, porque isso abriria um jeito de descobrir quais e-mails existem. Conta: com o teto global de 10 hashes por segundo, o máximo realista fica entre 18 e 45 mil linhas. | Sem isso, só e-mails que existem bloqueariam (CA7.3). | Contar só no `usuario`. |
| **Senha atual errada** (trocar senha, trocar e-mail) conta nos mesmos `tentativas_falhas` do login; no limite, 423; o erro é **403 `senha_atual_incorreta`**, nunca 401. | Força bruta com sessão roubada; não confundir com "Você foi desconectado" (CA3.11, CA5.10). | 401. |
| **Redefinir a senha zera o bloqueio** e funciona com a conta bloqueada; `recuperar-admin` reenvia um link de redefinição a um Administrador ativo. | O único Administrador não pode ficar trancado fora (RN11, CA1.11b, CA1.16). | Só o desbloqueio por outro Administrador. |
| **Lista de senhas comuns** versionada em arquivo de dados (as 10.000 mais comuns de uma lista pública, só as que passariam nas outras regras), gerada por um script, com fonte e licença em `docs/dependencias.md`. Senha e lista comparadas em minúsculas e normalizadas em Unicode (NFKC). | Sem pacote nem serviço externo. | Consulta a serviço de vazamentos. |
| **"Último uso" da sessão** gravado depois da resposta, com base na linha já lida (0 consulta extra), no máximo 1 vez por minuto por sessão (mapa em memória, limpo ao revogar e ao expirar a sessão, para vinte requisições do mesmo minuto não gerarem vinte `UPDATE`), `UPDATE … WHERE ultimo_uso < $agora − 1 min` e `.catch`. A janela de inatividade renova com até 1 minuto de atraso (documentado). | Autenticação sem escrita por requisição. | Gravar a cada requisição. |
| **Navegador e sistema** guardados só como valores curtos de uma lista fechada ("Chrome", "Windows"…), nunca o `User-Agent` bruto; o cabeçalho é cortado em 256 caracteres antes do leitor. | Entrada não confiável vira texto de tela. | Guardar o UA. |
| **Log de segurança** separado: um logger filho (`canal: "seguranca"`, que o coletor de logs da produção separa por esse campo; Fase 7) só com campos permitidos (evento, IP, id da requisição, id do usuário, identificador `HMAC` do e-mail). O mascarador de log passa a cobrir também `link`, `email` e `csrf`. | Repúdio e vazamento (RN27, CA7.9); o mascarador de hoje (`senha\|token\|authorization\|cookie`) não pegava e-mail nem link. | Misturar com o log da aplicação. |

## 2. Rotas e contratos

Todas sob `/api/admin`, só JSON, `bodyLimit` de **10 KB**, entrada `.strict()` e saída por schema. **IP** = limite `LIMITE_ACESSO_POR_IP` (20 por 15 min), aplicado **antes** de qualquer hash. **Hash** = passa pela fila de hash (503 se cheia). Erros no formato único da Fase 0.

**Saída de usuário** (lista fechada): `id`, `nome`, `email`, `papel`, `situacao` (derivada: convite pendente, convite expirado, ativo, bloqueado, desativado), `ultimoAcesso`, `criadoEm`. Nunca `senha_hash`, `tentativas_falhas`, `bloqueado_ate` nem `convidado_por`.

| Método e rota | Papel | Limite | Entrada (`.strict()`) | Saída | Erros |
|---|---|---|---|---|---|
| `POST /login` | público | IP, Hash | `email`, `senha`, `manterConectado?` | 200 `{ usuario, csrfToken }` + cookie | 400, 401 `credenciais_invalidas`, 403 `conta_desativada`, 423 `conta_bloqueada`, 429, 503 |
| `POST /logout` | público (só `Origin`) | — | vazia | 204 + cookie apagado | 403 `csrf_invalido` |
| `POST /esqueci-senha` | público | IP + 3/h por e-mail | `email` | 202 `{ mensagem }` (igual sempre, antes de qualquer trabalho) | 400, 429 |
| `POST /redefinir-senha` | público | IP, Hash | `token`, `senha` | 200 como o login | 400 `link_invalido`, 400 `validacao`, 429, 503 |
| `POST /aceitar-convite` | público | IP, Hash | `token`, `senha`, `manterConectado?` | 200 como o login | 400 `link_invalido`, 400 `validacao`, 429, 503 |
| `POST /confirmar-troca-email` (D25) | público | IP | `token` | 204 (derruba **todas** as sessões da pessoa) | 400 `link_invalido`, 409 `conflito` |
| `GET /minha-conta` | logado | geral | — | `{ usuario, csrfToken, emailPendente? }` | 401 |
| `PUT /minha-conta` | logado | geral; com `emailNovo`, também IP, e-mails/h e Hash | `nome?`, `emailNovo?` + `senhaAtual` (obrigatória com `emailNovo`: ausente é 400, errada é 403) | `{ usuario, emailPendente? }` | 400, 403 `senha_atual_incorreta`, 409, 423, 429 |
| `PUT /minha-conta/senha` | logado | geral, IP, Hash | `senhaAtual`, `senhaNova` | 204 | 400, 403 `senha_atual_incorreta`, 423, 429, 503 |
| `GET /minha-conta/sessoes` | logado | geral | — | `[{ id, navegador, sistema, ultimoUso, atual }]` | 401 |
| `DELETE /minha-conta/sessoes/{id}` | logado | geral | — | 204 | 404 |
| `DELETE /minha-conta/sessoes` (D25) | logado | geral | — | 204 (todas menos a atual) | 401 |
| `GET /usuarios?pagina=&situacao=` | administrador | geral | query (`pagina` 1 a 1000, `situacao` em lista fechada) | `{ itens, total, pagina }`, 25 por página, sem excluídos | 400, 403 |
| `POST /usuarios` | administrador | geral, e-mails/h | `nome`, `email` (ASCII), `papel` | 201 `{ usuario, convite: { emailEnviado, link } }` | 400, 409, 429 |
| `PUT /usuarios/{id}` | administrador | geral | `nome?`, `papel?` | 200 `{ usuario }` | 400, 404, 409 `acao_nao_permitida` |
| `DELETE /usuarios/{id}` | administrador | geral | `confirmacao` = `"EXCLUIR"` | 204 | 400, 404, 409 `acao_nao_permitida` |
| `POST /usuarios/{id}/reenviar-convite` | administrador | geral, e-mails/h | vazia | 200 `{ convite: { emailEnviado, link } }` | 404, 409, 429 |
| `POST /usuarios/{id}/desativar` | administrador | geral | vazia | 200 `{ usuario }` | 404, 409 `acao_nao_permitida` |
| `POST /usuarios/{id}/reativar` | administrador | geral | vazia | 200 `{ usuario }` | 404, 409 |
| `POST /usuarios/{id}/desbloquear` | administrador | geral | `enviarLinkDeSenha?` | 200 `{ usuario }` | 404 |

`{id}` é sempre um identificador válido (400 se não for); usuário excluído responde 404 em tudo. **20 rotas × 5 papéis** entram na matriz de autorização (CA3.10); nas públicas, "desativado" e "sessão expirada" dão o mesmo que "anônimo". Um teste à parte cobre "papel certo, sem token CSRF".

**Decisões de comportamento do plano (dentro da spec):**
- Só se **desativa** quem está ativo, e só se **reativa** quem está desativado; para desfazer um convite errado, **exclui-se**.
- O `DELETE /usuarios/{id}` tem corpo (`confirmacao`), porque o servidor também confere o EXCLUIR.
- "Convite expirado" na lista é: situação convidado **e nenhum token de convite ainda válido** (usa o relógio injetado), então continua certo depois da limpeza; total e página saem numa consulta só (`count(*) OVER()`), com `ORDER BY criado_em, id`.
- **Comandos de instalação** (sem rota): `criar-admin --nome --email` e `recuperar-admin --email`. Ambos gravam `atividade` (ação `criar_admin_cli` e `recuperar_admin_cli`, `usuario_id` nulo), nunca imprimem link nem senha, e recusam o caso errado (`criar-admin` com e-mail novo enquanto existe outro convite pendente de Administrador, ou com Administrador ativo; `recuperar-admin` para quem não é Administrador ativo). Rodar `criar-admin` de novo com o mesmo e-mail reenvia o convite e grava o nome informado (antes de existir um Administrador, é o único jeito de corrigir o nome; review-gate C).
- Em e-mails, `nome` com HTML ou quebra de linha: o Zod recusa quebra de linha, caractere de controle, `://` e `www.` (nada de link no e-mail oficial); o resto vai como texto puro.
- O **teto de e-mails por hora** conta linhas de `atividade` da pessoa na última hora (`convite_enviado`, `convite_reenviado`, `troca_email_pedida` e `link_de_senha_enviado`, gravada ao desbloquear com link), então sobrevive a reinícios. `atividade` grava **uma linha por bloqueio**, não uma por tentativa (423 repetido não grava).

## 3. Banco de dados

Uma migration (`usuarios_e_sessoes`, skill `prisma-migration`), revisada antes de aplicar. Ids `uuid` com `gen_random_uuid()` (PostgreSQL 17, sem extensão). Datas `timestamptz`, relógio da aplicação (injetado). Textos curtos com `CHECK` de tamanho.

| Tabela e campos | Justificativa | Rollback |
|---|---|---|
| **`usuario`**: `id`, `nome`, `email` (único, minúsculo), `senha_hash`, `papel` (`admin`/`editor`), `situacao` (`convidado`/`ativo`/`desativado`/`excluido`), `tentativas_falhas`, `primeira_falha_em`, `bloqueado_ate`, `ultimo_acesso`, `criado_em`, `convidado_por`, `excluido_em`. `CHECK (email = lower(email))`, `CHECK` de que excluído não tem nome, e-mail nem senha (e os outros têm). | A spec define os campos; acrescento `primeira_falha_em` (janela de 15 min) e `excluido_em` + situação `excluido` (a spec lista "Excluído" e mantém o `id`). O índice único aceita vários nulos, e o e-mail excluído volta a poder ser convidado. | `DROP TABLE` (reversível enquanto vazia; depois, só com backup). |
| **`token`**: `id`, `usuario_id`, `tipo` (`convite`/`redefinir_senha`/`trocar_email`), `hash` (único), `criado_em`, `expira_em`, `usado_em`, `invalidado_em`, `email_novo`. | Só o hash (RN23). Invalidar marcando preserva a contagem por hora; o `UPDATE` atômico decide quem usa primeiro (CA4.2). `email_novo` é apagado junto com o token na exclusão (CA1.12b). | idem |
| **`sessao`**: `id`, `usuario_id`, `token_hash` (único), `criada_em`, `ultimo_uso`, `expira_em` (= `min(agora + janela, limite_em)`), `limite_em` (teto de 90 dias), `lembrar`, `navegador`, `sistema`, `ip`. | A spec lista `cidade` (D13: fica de fora) e não lista `sistema`, `lembrar` nem `limite_em`, que a regra de sessão e a tela de Aparelhos exigem. Revogar = apagar a linha. | idem |
| **`atividade`**: `id`, `usuario_id` (quem fez; nulo = comando de instalação), `acao`, `alvo_tipo`, `alvo_id`, `resumo` (estruturado, curto, **sem nome nem e-mail**), `ip` (D22), `criado_em`. | Gravada na mesma transação da ação. Guarda o IP (dado pessoal) por 12 meses, com limpeza nesta fase. | idem |
| **`tentativa_desconhecida`**: `chave` (HMAC do e-mail, chave primária), `falhas`, `primeira_falha_em`, `bloqueado_ate`. | Faz o e-mail inexistente bloquear igual ao existente (CA7.3). Teto de linhas; some na limpeza. | idem |

**Índices** (cada um com a consulta que o usa):

| Índice | Consulta | `EXPLAIN` esperado |
|---|---|---|
| `usuario(email)` único | login, convite repetido (CA2.3), troca de e-mail | Index Scan, 1 linha |
| `token(hash)` único | abrir um link | Index Scan, 1 linha |
| `token(usuario_id, tipo, criado_em)` | contar pedidos de redefinição na última hora (CA5.2); invalidar os anteriores; "convite expirado" na lista | Index Scan por `usuario_id` e `tipo` |
| `sessao(token_hash)` único | **autenticar toda requisição** (junta com `usuario`) | Index Scan + Nested Loop por chave primária, 1 consulta |
| `sessao(usuario_id)` | listar e revogar sessões de uma pessoa | Index Scan |
| `atividade(criado_em)` | limpeza de 12 meses (nesta fase); contar os e-mails da última hora de quem convida, reenvia, desbloqueia com link ou pede troca de e-mail (`contarEnviosDe`, que filtra pessoa e ação depois do índice: ~1 ms com ~1.700 atividades por hora, medido na T016) | Index Range Scan; se a Fase 3 gravar uma atividade por produto (milhares por hora), antecipar `atividade(usuario_id, criado_em)` |
| `tentativa_desconhecida(primeira_falha_em)` | limpeza em lotes dos vencidos | Index Range Scan |

Sem mais índices: `usuario` terá dezenas de linhas; **não há índice em `sessao(expira_em)` nem `token(expira_em)`**: a limpeza vive de lotes e entra índice só se a T016 mostrar lentidão. O índice de `atividade` por pessoa entra na Fase 6, com a consulta que o usa. **O `EXPLAIN (ANALYZE, BUFFERS)` da autenticação** é salvo em `docs/perf/` na T016, com 50 mil sessões semeadas e `ANALYZE` (com poucas linhas o planejador escolhe Seq Scan).

**Limpeza periódica** (T015, a cada hora, `unref`, parada no desligamento): sessões e tokens vencidos, contadores vencidos e `atividade` com mais de 12 meses, **em lotes** pela chave primária (`DELETE … WHERE id IN (SELECT id … WHERE <condição inteira> LIMIT 5000)`, de modo que o lote nunca pega linha ainda bloqueada), com pausa curta entre lotes, parada quando o lote apaga menos de 5.000 e prazo total de 60 s: cada comando fica muito abaixo do corte de 5 s do pool de administração. O `EXPLAIN` de cada `DELETE` (`atividade`, `tentativa_desconhecida`, `sessao`, `token`) é salvo em `docs/perf/` com 100 mil linhas (T016); sem índice em `expira_em`, cada lote pode varrer a tabela, e a medição decide se entra um índice.

## 4. Módulos afetados

```
api/src/
  config/env.ts                    novas variáveis (abaixo)
  plugins/acesso.ts                a recusa 401 vira sessão + papel + Origin/CSRF (mantém a matriz)
  plugins/logs.ts                  o mascarador cobre também link, email e csrf
  shared/erros.ts                  erros novos (sem_permissao, conta_bloqueada, conta_desativada, link_invalido,
                                   acao_nao_permitida, csrf_invalido, sessao_expirada, credenciais_invalidas, senha_atual_incorreta)
  modules/auth/                    senha, tokens, sessoes, login, rotas públicas, fila de hash
  modules/usuarios/                convidar, listar, editar, desativar, reativar, desbloquear, excluir
  modules/minha-conta/             nome, e-mail, senha, aparelhos
  modules/atividades/              gravar e limpar (repository + tipos das ações)
  modules/email/                   EmailSender, adaptadores (mailpit, resend, memória), modelos, fila de tarefas
  modules/seguranca/               log de segurança (campos permitidos)
  cli/criar-admin.ts, recuperar-admin.ts   comandos de instalação (scripts npm)
api/prisma/                        schema + migration
api/scripts/gerar-senhas-comuns.ts gera o arquivo de dados da lista
api/tests/                         unit/, integration/, security/ e fábricas de usuário
```

**Variáveis novas** (validadas por Zod; segredos só em `api/.env`; `.env.example` documentado):

| Variável | Padrão | Observação |
|---|---|---|
| `SEGREDO_DA_APLICACAO` | — | obrigatória, 32 bytes em base64; o valor de exemplo é recusado em produção |
| `ORIGENS_DA_ADMIN` | — | lista exata de origens que podem escrever (obrigatória fora de teste; subconjunto de `CORS_ORIGENS` se esta não é vazia) |
| `URL_DA_ADMIN` | — | base dos links dos e-mails (ex.: `https://bahiafalcao.com.br/admin`) |
| `EMAIL_PROVEDOR` / `EMAIL_REMETENTE` / `RESEND_API_KEY` / `MAILPIT_URL` | `mailpit` / `nao-responda@bahiafalcao.com.br` / — / `http://127.0.0.1:8025` | `mailpit` é recusado em produção; a chave é obrigatória com `resend` |
| `SESSAO_INATIVIDADE_MIN` / `SESSAO_LEMBRAR_DIAS` / `SESSAO_TETO_DIAS` | 480 / 30 / 90 | D3, D21 |
| `CONVITE_DIAS` / `LINK_SENHA_MIN` / `LINK_EMAIL_MIN` | 7 / 60 / 60 | D3 |
| `SENHA_MINIMO` | 8 | D28 (configurável) |
| `BLOQUEIO_TENTATIVAS` / `BLOQUEIO_JANELA_MIN` / `BLOQUEIO_PAUSA_MIN` | 5 / 15 / 15 | D3 |
| `LIMITE_ACESSO_POR_IP` | 20 (por 15 min) | D24 |
| `LIMITE_HASHES_POR_SEGUNDO` | 10 | teto global do trabalho de hash |
| `LIMITE_EMAILS_POR_HORA` | 20 | por pessoa que dispara convite, reenvio, troca de e-mail ou link de senha ao desbloquear |
| `UV_THREADPOOL_SIZE` | 8 | no ambiente de execução, não no código |

## 5. Riscos e ameaças (STRIDE resumido)

| Ameaça | Ativo | Mitigação | Teste que comprova |
|---|---|---|---|
| **Falsificação:** adivinhar senha, token ou sessão | contas | Argon2id; tokens e sessão de 256 bits, só o hash no banco; bloqueio 5/15/15 + limite por IP; sessão nova a cada login (fixação) | CA5.1, CA7.4, CA7.5 |
| **Falsificação:** força bruta da senha atual com uma sessão roubada | contas | senha atual errada conta no bloqueio, 403 e depois 423 | CA5.10, CA3.11 |
| **Falsificação:** sessão roubada troca o e-mail e toma a conta | contas | troca de e-mail exige senha atual; aviso ao antigo ao pedir e ao confirmar; confirmar apaga os tokens e derruba as outras sessões; redefinir ou trocar a senha (o que o aviso manda fazer) invalida a troca pendente | CA1.13b a CA1.13d, CA1.6b |
| **Falsificação:** CSRF e login CSRF | sessão | token HMAC por sessão + `Origin` exato nas autenticadas; só `Origin` nas públicas | CA3.6 |
| **Adulteração:** mass assignment (virar admin pelo corpo) | papel e situação | `.strict()` em toda entrada; papel só por `PUT /usuarios/{id}` de Administrador | CA2.8, CA3.2 |
| **Adulteração:** reuso ou corrida num link; link de pessoa desativada; senha fraca queimando o link | convites e senhas | `UPDATE` atômico com o estado esperado; desativar e excluir invalidam os tokens; regras de senha antes de consumir | CA4.2, CA2.9, CA5.9 |
| **Repúdio:** negar uma ação sobre usuários, um login ou o uso do link do convite | auditoria | `atividade` na mesma transação, com quem, quando, o quê e IP, inclusive `convite_link_exibido` e os comandos de instalação; log de segurança separado. *Risco aceito:* o Administrador que copia o link pode agir como a pessoa; fica registrado quem viu o link e o IP e o navegador do aceite. | CA7.7 |
| **Vazamento:** enumerar e-mails (login, esqueci, bloqueio, aviso por e-mail, tempo) | lista de usuários | resposta única; hash falso em todo caminho sem hash; bloqueio também para inexistente; 202 antes de qualquer trabalho; avisos fora da requisição. *Risco aceito (D31):* `PUT /minha-conta` com e-mail já cadastrado dá 409, só a quem está logado. | CA7.1, CA7.2, CA7.3, CA7.10 |
| **Vazamento:** hash, token, link ou e-mail em resposta, log ou `atividade` | credenciais | schemas de saída fechados; `resumo` sem dado pessoal; mascarador ampliado; log de segurança com campos permitidos; `#token=` | CA7.8, CA7.9, CA7.7 |
| **Vazamento:** dado de usuário excluído (LGPD) | dados pessoais | nome, e-mail e hash viram nulos; tokens (com `email_novo`) e sessões apagados; `atividade` só com `id` e IP (retido 12 meses, com limpeza) | CA1.12, CA1.12b, CA5.7 |
| **Negação de serviço:** hash caro como arma | CPU e memória | corpo de 10 KB, senha ≤ 128; limite por IP **antes** do hash; fila de 8 por 2 s com 503; teto global por segundo; link falso não calcula hash; concorrência por CPU | CA5.3, CA5.8, CA5.9, T016 |
| **Negação de serviço:** tabelas que crescem por ação do atacante (tentativas, atividade, sessões) | banco | falha de e-mail desconhecido só no log; teto de linhas; limpeza em lotes com índice; atividade de 12 meses apagada | CA5.7 |
| **Negação de serviço:** spam de e-mails (convite, reenvio, troca, aviso) | e-mail e reputação do domínio | teto de e-mails por hora por pessoa; fila de envio limitada | CA5.11, CA6.5 |
| **Negação de serviço:** bloquear a conta de outra pessoa de propósito | disponibilidade | pausa curta (15 min), limite por IP, desbloqueio por Administrador, **redefinição por link desbloqueia**, `recuperar-admin` | CA5.1, CA1.11b, CA1.16 |
| **Negação de serviço:** inundar o login com um bando de IPs até esgotar o teto global de hashes | login legítimo | *Risco aceito:* sessões já abertas não são afetadas, o teto responde 503 e `recuperar-admin` e o desbloqueio são a saída. O teto tem rajada de pelo menos 8 (5 logins simultâneos passam). | CA5.8 |
| **Repúdio e disponibilidade:** perder um aviso de segurança num reinício ou com a fila cheia | avisos por e-mail | *Risco aceito (D33):* a fila é em memória; descartar um aviso de segurança grava `atividade` e log; a fila de avisos é separada da do "esqueci a senha" | CA6.5 |
| **Elevação:** Editor acessa Usuários; papel antigo vale depois da mudança | RBAC | papel lido do banco a cada requisição (1 consulta, já junta com a sessão); verificação num gancho, nunca no handler | CA3.2, CA3.5, CA3.10 |
| **Elevação:** ficar sem Administrador ou rebaixar a si mesmo | operação | trava de transação nas ações que mudam o conjunto de administradores | CA3.8, CA4.1, CA4.9 |
| **Elevação:** sessão ou link de usuário desativado continua valendo | acesso | desativar apaga sessões e invalida tokens na mesma transação; o login, o aceite e a redefinição travam a linha do usuário antes de criar a sessão, a autenticação exige `situacao = 'ativo'` e reativar apaga as sessões | CA1.10, CA4.8, CA4.10, CA4.11, CA2.9 |
| **Elevação:** Editor usa o e-mail oficial para phishing | reputação | e-mails de texto puro, nome sem quebra de linha nem no assunto, ASCII no e-mail, teto por hora | CA2.4, CA2.11, CA5.11 |

## 6. Estratégia de testes

Banco real (Testcontainers) e relógio injetado em tudo o que tem prazo; fronteiras externas (e-mail) por um `EmailSender` de memória. Nenhum `sleep`.

| Critérios | Teste | Tipo |
|---|---|---|
| CA2.1, CA5.8, CA5.9, CA7.1 (base) | regras de senha (inclusive NFKC e lista), hash e verificação PHC, hash falso, permissão por hash liberada em `finally`, nunca aninhada, fila de 8 e prazo de 2 s com 503, teto global por segundo | unitário |
| CA2.5, CA2.9, CA4.2, CA5.5, CA7.4, CA1.6b | tokens: gerar, hash, validade, uso único atômico, estado esperado, invalidar sem apagar, contagem por hora | unitário + integração |
| CA6.1 a CA6.3, CA6.5 | adaptadores de e-mail (`fetch` falso, tempo limite, `body.cancel`), fila de tarefas (limite 100, descarta e registra, `.catch`), `emailEnviado`, texto puro; um teste contra o Mailpit real | unitário + integração |
| CA1.4, CA3.4, CA7.5, CA7.6 | sessões: janela, "lembrar", teto de 90 dias, `expira_em = min(...)`, último uso a cada minuto com mapa em memória, apagar a sessão antiga no login, `Max-Age` do cookie, leitor de navegador de lista fechada | unitário + integração |
| CA3.6, CA3.12, CA7.11 | CSRF e `Origin` (token certo, errado, de outra sessão; `null`, prefixo, sufixo, esquema, porta, `Referer` de origem exata), ordem 401 → 403 → 403 → 400, `X-Forwarded-For` não confiável | integração |
| CA3.1 a CA3.5, CA4.8, CA6.4 | autenticação e papéis no plugin `acesso`, com rotas de teste | integração |
| CA1.3, CA1.5, CA2.6, CA3.3, CA3.9, CA4.5, CA4.6, CA4.10, CA5.1, CA5.10, CA7.1, CA7.3 | login, logout, bloqueio (inclusive inexistente, convidado, excluído e a quinta tentativa), senha atual errada no bloqueio, sessões simultâneas, desativar no meio do login | integração + segurança |
| CA1.2, CA1.6, CA1.11b, CA2.5, CA4.2, CA4.3, CA4.11, CA5.2, CA5.5, CA6.2, CA6.3, CA7.2, CA7.10 | aceitar convite, esqueci e redefinir (inclusive conta bloqueada, resposta antes do banco, avisos depois da resposta, aceitar e redefinir ao mesmo tempo da desativação 20 vezes sem erro 500 nem sessão sobrando, 10 pedidos de "esqueci" geram no máximo 3 e-mails) | integração |
| CA1.7 a CA1.12, CA1.12b, CA1.15, CA2.2 a CA2.4, CA2.7, CA2.10, CA3.2, CA3.8, CA4.1, CA4.4, CA4.9, CA5.6, CA6.1 | usuários: convidar (`convite_link_exibido`), reenviar, listar (convite expirado depois da limpeza), editar, desativar, reativar, desbloquear, excluir (varredura sem dado pessoal), proteções, excluído dá 404, seis desativações simultâneas | integração |
| CA1.13, CA1.13b a CA1.13d, CA1.14, CA2.8, CA2.11, CA3.7, CA3.11, CA4.7, CA5.11 | Minha conta: nome, senha, e-mail com senha atual, aviso ao antigo no pedido e na confirmação, aparelhos, campo extra recusado, texto puro, teto de e-mails | integração |
| CA1.1, CA1.16 | comandos `criar-admin` e `recuperar-admin` (convite sai, nada de link na saída, falha de e-mail, rodar de novo, casos recusados, `atividade`) | integração |
| CA3.10, CA7.8, CA7.9 | matriz das 20 rotas × 5 papéis; teste "papel certo, sem CSRF"; varredura de respostas e de logs (aplicação e segurança) por hash, token, link, cookie, CSRF e e-mail | integração + segurança |
| CA2.8, CA5.3, CA5.4, CA7.6 (cache) | campo extra, limite por IP antes do hash, limites de tamanho, `no-store` | integração |
| CA7.7 | cada ação grava a linha certa em `atividade`, sem dado sensível; falha de e-mail desconhecido só no log de segurança | integração |
| CA5.7 | limpeza em lotes com 100 mil linhas vencidas (cada lote < 1 s), inclusive `atividade` de 12 meses e `tentativa_desconhecida`; o válido fica | integração |
| Metas do §5 da spec | autenticação (1 consulta pelo evento de consulta do Prisma, p95 < 15 ms), login (p95 < 800 ms com 5 simultâneos, atraso do laço < 50 ms), 50 logins simultâneos (503 em < 100 ms e rota pública com p95 < 300 ms), lista de 100 usuários; com 1, 2 e todas as CPUs; `EXPLAIN` salvo | desempenho |

## 7. Dependências novas

**Nenhuma.** O Argon2id vem do `crypto` do Node 26, o CSRF é código próprio, o e-mail usa `fetch`, e o `@fastify/cookie` já está na lista. A linha "`argon2` e `@fastify/csrf-protection` (Fase 1)" de `docs/dependencias.md` é trocada por esta decisão (T001). A única entrada nova é a **fonte e a licença da lista de senhas comuns** (dado, não pacote).

## 8. Complexidade justificada

- **CSRF próprio, PHC próprio e fila de hash:** cada um cabe em dezenas de linhas e evita três pacotes na cadeia de suprimentos; a fila é o que impede o hash caro de virar arma.
- **Tabela `tentativa_desconhecida`:** o preço de o bloqueio não revelar quais e-mails existem.
- **Trava de transação para os administradores:** é a única forma simples de cumprir "sempre ao menos 1 Administrador" com dois pedidos ao mesmo tempo.
- **Fila de tarefas em segundo plano:** iguala o tempo do "esqueci a senha" sem piso de tempo e impede acúmulo de e-mails pendentes.
- **Gravar o último uso depois da resposta, com mapa em memória:** autenticação sem escrita por requisição.
- **Log de segurança separado:** pedido pelo prompt (seção 6); sem ele, "repúdio" não tem mitigação.

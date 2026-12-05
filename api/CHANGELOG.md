# Histórico de mudanças da API

O formato segue o [Keep a Changelog](https://keepachangelog.com/pt-BR/1.1.0/). As datas são de 2026.

## [Não lançado] - Acesso e usuários (Fase 1, spec 002), em andamento

### Adicionado (bloco A: T001 a T005)

- Configuração do acesso: segredo da aplicação (base64, 32 bytes ou mais, com aleatoriedade mínima), `URL_DA_ADMIN`, origens da administração, prazos de sessão, convite e links, bloqueio, limites e e-mail (Resend ou Mailpit, com `MAILPIT_AUTH` opcional). Todas documentadas no `.env.example`.
- Migration `20261124200000_usuarios_e_sessoes`: `usuario`, `token`, `sessao`, `atividade` e `tentativa_desconhecida`, com `CHECK`s e só os índices usados.
- Senhas com Argon2id nativo do Node 26 (sem pacote novo), regras com lista de 21.433 senhas comuns, hash falso e fila de hash com teto (503 com `Retry-After`).
- Tokens de convite, redefinição e troca de e-mail: 256 bits, só o SHA-256 no banco, uso único atômico.
- E-mail por `fetch` (Resend e Mailpit), modelos de texto puro e fila de tarefas em duas faixas.

### Adicionado (bloco B: T006 a T009)

- Sessões: token opaco de 256 bits no cookie `__Host-sessao`, validade de 8 h (30 dias no "Manter conectado") com teto de 90 dias, último uso a cada minuto, revogar uma, as outras ou todas, e a lista de aparelhos de uma lista fechada de navegador e sistema.
- Migration `20261124210000_invariantes_de_acesso`: `expira_em <= limite_em`, `expira_em > criado_em` do token, tentativas não negativas e um só link de troca de e-mail pendente por pessoa.

- CSRF sem pacote: `Origin` exata nas rotas públicas de escrita; `Origin` e token anti-CSRF (HMAC do id da sessão) nas autenticadas; erro 403 `csrf_invalido` (T007).

- Autenticação por sessão no plugin `acesso`: 401 `nao_autenticado` ou `sessao_expirada`, 403 `sem_permissao`, `Origin` e CSRF na escrita, na ordem 401 → 403 papel → 403 origem e token → 400 corpo; uma consulta só por requisição (T008).

- Login e logout (`POST /api/admin/login` e `/logout`): bloqueio com a tentativa reservada antes do hash (também para e-mail que não existe), hash falso, sessão nova, cookie `__Host-sessao`, registro em `atividade` e log de segurança separado; o mascarador de log cobre link, e-mail, CSRF, hash e segredo (T009).

### Adicionado (bloco C: T010 a T013)

- Aceitar convite, "esqueci a senha" e redefinir senha (`POST /api/admin/aceitar-convite`, `/esqueci-senha` e `/redefinir-senha`): link validado por consulta barata antes de qualquer hash, senha fraca não gasta o link, consumo atômico sob a trava da pessoa, redefinir encerra as outras sessões e os outros links e avisa depois da resposta, "esqueci" responde 202 antes de qualquer trabalho e limita a 3 pedidos por hora por e-mail.

- Gestão de usuários (`/api/admin/usuarios`): convidar com link só na resposta e e-mail que pode falhar sem derrubar a ação, reenviar, listar (25 por página, situação derivada, sem excluídos), editar, desativar, reativar, desbloquear e excluir (LGPD); só o Administrador; as proteções (a si mesmo, o último Administrador ativo) valem com pedidos ao mesmo tempo pela trava de transação dos administradores; teto de e-mails por hora (T011).

- Minha conta (`/api/admin/minha-conta`): nome, senha (a atual conta nas tentativas do login, 403 e 423), troca de e-mail com confirmação no endereço novo e avisos ao antigo, aparelhos (listar, desconectar, sair de todos os outros) e `POST /confirmar-troca-email` (T012).

- Comandos de instalação `criar-admin` e `recuperar-admin` (`npm run criar-admin -w api -- --nome … --email …`): primeiro Administrador com convite pendente (se o e-mail falha, o comando falha sem mostrar o link e rodar de novo reenvia) e link de redefinição para um Administrador ativo; a saída nunca traz link, token nem senha; registro em `atividade` sem pessoa (T013).

### Adicionado (fechamento: T014)

- Limite por IP (`LIMITE_ACESSO_POR_IP`) antes do hash em `PUT /api/admin/minha-conta/senha` e em `PUT /api/admin/minha-conta` com `emailNovo`; trocar só o nome não conta no limite.
- O log da aplicação diz o tipo do P2028 (`nao_comecou`, `prazo_vencido` ou `transacao_fechada`, este em `error`); a resposta continua 503.
- Cobertura mínima de 90% conferida por módulo (`src/modules/*`), em `src/plugins` e em `src/shared`; `src/cli` entra na cobertura.
- Testes: matriz de autorização com sessões reais (desativado e expirada com a linha no banco) e "papel certo, sem CSRF"; varredura de respostas e de logs em todas as rotas; entrada e limites; `atividade` de cada ação; consultas por leitura; CA1.9, CA7.5 e CA5.10 pelo HTTP; CA4.3 com ordem forçada; ramos de Minha conta e da instalação; códigos de saída dos comandos.

### Adicionado (T015)

- Limpeza em lotes de 5.000 (`modules/limpeza`), com pausa e prazo de 60 s: contadores de e-mail desconhecido, sessões e links vencidos e `atividade` de mais de 12 meses; acima de 200 mil linhas em `tentativa_desconhecida`, alerta `tentativas_desconhecidas_acima_do_limite` e apaga já as vencidas.
- A limpeza roda de hora em hora (uma por vez) e para no desligamento, esperando o lote em andamento antes de fechar o banco; o login confere o teto a cada 1.000 tentativas novas, sem esperar. Cada tabela é independente: a falha grava o evento de alerta `limpeza_falhou` no log de segurança e espera a hora seguinte (D35).

### Mudado (T016)

- Escritas em `usuario` pedem só o `id` de volta: o hash da senha não volta mais no `RETURNING`.
- `GET /api/admin/minha-conta` faz a autenticação e 1 consulta (eram 2) e não lê o hash da senha.
- Aceitar convite e redefinir a senha leem o link e a pessoa numa consulta antes do hash.
- Desconectar um aparelho e sair de todos os outros sem transação em volta do `DELETE`.
- Medidor de performance em dois processos, com banco descartável pelo Testcontainers (`npm run test:perf -w api`); resultados e planos em `docs/perf/`. O teste do prazo da transação não espera mais 5,6 s.

### Mudado (T017)

- `POST /api/admin/confirmar-troca-email` só apaga o cookie do navegador se ele era de uma sessão da pessoa que confirmou (antes apagava sempre, mesmo o de outra pessoa).
- O 409 da confirmação da troca de e-mail não aponta mais o campo `emailNovo`, que não existe no corpo dela; a mensagem diz "Este e-mail já está em uso.".
- O pedido de troca de e-mail confere o teto de e-mails por hora antes do hash da senha atual: no teto, 429 sem gastar hash nem tentativa.
- Criar um link não traz mais o hash nem o e-mail novo no `RETURNING`.
- Refatorações sem mudar resposta: o que as rotas repetiam vai para `modules/auth/rotas-comuns.ts`, as unidades de tempo para `shared/tempo.ts`, a situação derivada é um fragmento de SQL só, as rotas de usuários sem `as`, Minha conta sem dependências que não usava, a instalação sem importar o repositório de Minha conta e as checagens do último Administrador numa função, marcada como defesa em profundidade.
- Documentação: `README.md` com as rotas e os comandos da fase, `.env.example` com o alcance atual dos limites, a tabela de comandos do `CLAUDE.md` e a decisão D36 ("Este já é o seu e-mail") em `docs/decisoes-em-aberto.md`.

### Corrigido (review-gate do bloco C)

- Redefinir ou trocar a senha cancela a troca de e-mail pendente: quem pediu a troca com a senha roubada não a confirma depois que a dona troca a senha (RN15).
- A transação da administração tem prazo de 8 s (cabem duas esperas de trava de 3 s) e o P2028 do Prisma vira 503, não 500.
- Editar quem tem convite válido mostra `convite_pendente` (mostrava `convite_expirado`).
- O pedido de troca de e-mail trava a pessoa e recusa quem foi desativado no meio; nome e e-mail juntos gravam `nome_alterado`.
- Desbloquear com link de senha conta no teto de e-mails por hora (`link_de_senha_enviado`).
- `EMAIL_PROVEDOR=resend` sem chave falha em vez de mandar ao Mailpit; a escolha do adaptador tem teste.
- O serviço de instalação lê o banco por repositório; rodar `criar-admin` de novo com outro nome corrige o nome.
- Testes: CA4.3 (reenviar e aceitar ao mesmo tempo), 503 da fila de hash em Minha conta, relógio parado nos testes de rota.

### Corrigido (review-gate do bloco B)

- O desligamento espera as filas de segundo plano antes de fechar o banco (eram dois hooks na ordem inversa).
- O 503 do login sai antes de tocar no banco (`FilaDeHash.haVaga()`), sem reservar tentativa nem deixar linha de e-mail desconhecido.
- `conta_bloqueada` em `atividade` é gravado mesmo com a fila cheia; o aviso descartado é rastreado pela fila do banco.
- O limite por IP usa o prefixo /64 do IPv6; CSRF recusado e acesso negado vão para o log de segurança.
- O cookie do "Manter conectado" é reemitido quando a sessão é renovada; o pool de administração tem `lock_timeout` de 3 s.
- Camadas: repositório de usuários, `sair()` no serviço, `logout` com corpo estrito.
- A vaga na fila de hash é reservada de forma síncrona antes de tocar no banco (`reservarVaga`): numa rajada, o 503 sai sem nenhuma ida ao banco. A devolução só desfaz o bloqueio da própria reserva e a linha de e-mail desconhecido some em corrida.
- IPv4 mapeado em hexadecimal vale como IPv4 no limite por IP; o desligamento registra pendências; a concorrência de hash usa `availableParallelism`.

### Corrigido (review-gate do bloco A)

- A fila de tarefas não derruba mais o processo quando um callback de log lança.
- Envio de e-mail com tempo limite de 5 s e sem seguir redirecionamento.
- Hash guardado com parâmetros acima de 128 MiB ou 6 passes é recusado; o balde de fichas ignora relógio que anda para trás.
- `URL_DA_ADMIN` e `MAILPIT_URL` recusam caractere escondido (e `MAILPIT_URL`, usuário e senha); `EMAIL_REMETENTE` aceita só o formato simples.
- O nome da pessoa nos e-mails perde também os caracteres de formato do Unicode.
- `tokens.ts` separado em regra e repositório; as funções que gravam só aceitam transação.

## [0.1.0] - Fundação (Fase 0, spec 000), 23/11

### Adicionado

- Projeto `api/` (Fastify 5, Zod 4, Prisma 7, PostgreSQL 17) em TypeScript estrito, com lint que barra `any`, SQL montado com texto, `eval` e `new Function`.
- Configuração validada no início (`src/config/env.ts`): a API não sobe com variável faltando ou inválida, e a mensagem cita só os nomes.
- Banco com dois pools (público e administração), limites de tempo próprios e tradução dos erros do banco.
- Migration `20261123180000_extensoes`: `unaccent`, `pg_trgm` e `f_unaccent`.
- Formato único de erro, `x-request-id` e logs sem dados sensíveis.
- Cabeçalhos de segurança, CORS exato, limite de requisições e IP real só do proxy confiável.
- Acesso obrigatório em toda rota e matriz de autorização.
- Rotas `GET /health/live` e `GET /health/ready`, servidor e desligamento gracioso.
- Ambiente local em Docker (PostgreSQL e Mailpit), testes com PostgreSQL real (Testcontainers) e cobertura mínima de 90%.
- Esteira: `pre-commit` com gitleaks e lint-staged; CI com conferência da cadeia de suprimentos (check-lock antes do `npm ci`, audit, assinaturas, gitleaks, workflows fixados por SHA); Dependabot com espera de 7 dias.
- Desligamento com limite de 8 s (`src/desligamento.ts`) e o script `npm run audit -w api`.

### Corrigido (review-gate da fundação)

- O 401 das rotas não públicas passa pelos cabeçalhos de segurança, pelo CORS e pelo limite de requisições.
- O check-lock confere o lockfile inteiro (forma, registro, integridade sha512, versão em semver estrito), exige o tarball do próprio pacote, só aceita `name` diferente da pasta quando o apelido já estava na base ou está no `allowAliases` do `package.json` da raiz, segue a regra de bundle do npm, só aceita link para um workspace do `package.json` da raiz (o do lockfile não vale), recusa data de publicação inválida e pega o mesmo `nome@versão` com outro conteúdo.
- Banco fora do ar, reiniciando, cheio, com a conexão caída ou com a consulta cortada por tempo responde 503, e não 500.
- O log de erro inesperado leva os códigos do erro e não leva a mensagem, nem quando ela tem várias linhas ou imita a pilha; uma pilha que não começa pela mensagem fica de fora. O log registra o molde da rota, e não os valores do caminho.
- Rota sem resposta 2xx declarada e `TRUST_PROXY` com faixa larga demais (inclusive no IPv4 mapeado) impedem a API de subir.
- A conferência dos workflows (CA7.6) virou um módulo testado que falha fechado: recusa a palavra `write` em qualquer lugar fora de comentário, os recursos do YAML que escreveriam o mesmo de outro jeito (âncora, tag, chave complexa, `uses` sem valor na linha, escapes `\u`/`\x`), action sem SHA (com ou sem aspas), action local fora do repositório e os gatilhos `pull_request_target` e `workflow_run`. É uma heurística rígida, não um parser; o controle de verdade é a proteção da `main` (D19).
- Conexões com o banco: sessão parada numa transação por 10 s é encerrada; erro numa conexão ociosa vai para o log em vez de derrubar o processo; porta ocupada fecha o banco.

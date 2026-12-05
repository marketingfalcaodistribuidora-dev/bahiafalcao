# Tarefas 002: Acesso e usuários (Fase 1 da API do catálogo)

- **Plano:** [plan.md](./plan.md) (aprovado em 24/11/2026)
- **Progresso:** 16 de 17 (bloco C aprovado; T016 com o que depende da VPS pendente)

Regras:
- cada tarefa leva **até 2 h** e traz **o teste antes do código**, com a falha mostrada (mesmo formato da Fase 0, decisão R11: teste e código na mesma tarefa, nunca o código antes);
- o `review-gate` roda **por bloco** (A, B e C) e no fim; Crítico e Alto são corrigidos antes de seguir;
- um commit por assunto; nada vai para a `main` (decisão de 24/11/2026).

## Bloco A: base das credenciais

- [x] T001 Dependências e configuração (feita em 24/11/2026: 38 testes vistos vermelhos antes, 74 passando; a fonte e a licença da lista de senhas comuns ficam para a T003, que gera a lista; o aviso do `UV_THREADPOOL_SIZE` no boot também):
  - teste antes: as variáveis novas do plano §4 (padrões, limites, `SEGREDO_DA_APLICACAO` de 32 bytes em base64 e o valor de exemplo recusado em produção, `ORIGENS_DA_ADMIN` obrigatória fora de teste e subconjunto de `CORS_ORIGENS`, `mailpit` recusado em produção, `RESEND_API_KEY` com `resend`, `SENHA_MINIMO`);
  - `src/config/env.ts` e `api/.env.example` (com `UV_THREADPOOL_SIZE=8`); `docs/dependencias.md`: sem pacote novo, e a fonte e a licença da lista de senhas comuns.
  - Critérios: RN13, RN16, RN21, RN22 (base de configuração).
- [x] T002 Banco (feita em 24/11/2026: 17 testes de integração vistos vermelhos antes, 17 passando; migration `20261124200000_usuarios_e_sessoes`; o `EXPLAIN` da autenticação fica para a T016, com volume semeado): tabelas `usuario`, `token`, `sessao`, `atividade` e `tentativa_desconhecida` (skill `prisma-migration`):
  - teste antes (integração): e-mail único sem diferenciar maiúsculas, `CHECK` do e-mail minúsculo, excluído sem dados pessoais, token e sessão com hash único, `invalidado_em`, tamanhos máximos, índices existentes (e nenhum a mais);
  - schema e migration revisada, com rollback.
  - Critérios: CA2.2, CA2.3, CA1.12 (base de dados), RN23.
- [x] T003 Senhas e fila de hash (feita em 24/11/2026: testes vistos vermelhos antes, 368 unitários passando; lista de 21.433 senhas comuns com fonte e licença em `docs/dependencias.md`; aviso do `UV_THREADPOOL_SIZE` no boot; `Retry-After` no 503):
  - teste antes: regras (mínimo configurável, letra e número, diferente do e-mail, fora da lista com NFKC e minúsculas, máximo 128), hash e verificação Argon2id no formato PHC, rehash quando os parâmetros mudam, hash falso com os mesmos parâmetros, uma permissão por hash liberada em `finally` e nunca aninhada, fila de 8 e prazo de 2 s com 503 `indisponivel` e `Retry-After`, teto global por segundo, concorrência por CPU;
  - `modules/auth/senha.ts`, a lista de senhas comuns e o script que a gera.
  - Critérios: CA2.1, CA5.4, CA5.8, CA7.1 (base).
- [x] T004 Tokens (feita em 24/11/2026: 19 testes vistos vermelhos antes, 3 unitários e 16 de integração passando, inclusive quatro consumos simultâneos com um só vencedor; as corridas com desativar e reenviar do CA4.3 são provadas na T010):
  - teste antes: 256 bits, só o hash guardado, validade (relógio controlado), uso único atômico com duas chamadas ao mesmo tempo, estado esperado da pessoa (convidado ou ativa), invalidar sem apagar, contagem por `criado_em` na última hora, redefinir ou trocar a senha invalida os outros links, só um `trocar_email` pendente, comparação em tempo constante onde há comparação em memória;
  - `modules/auth/tokens.ts` (service e repository).
  - Critérios: CA1.6b, CA2.5, CA2.9, CA4.2, CA4.3, CA5.5, CA7.4.
- [x] T005 E-mail e fila de tarefas (feita em 24/11/2026: 40 testes unitários, 2 de configuração e 2 de integração contra o Mailpit real vistos vermelhos antes; o review-gate do bloco A pediu mais 22 testes, vistos vermelhos antes das correções):
  - teste antes: modelos de **texto puro** (convite, redefinição, troca de e-mail, aviso ao antigo no pedido e na confirmação, "senha alterada", "conta bloqueada") com o link `#token=` e o nome fora do assunto; adaptadores Mailpit e Resend por `fetch` falso, com tempo limite e `body.cancel()`; `emailEnviado`; falha não derruba a ação; fila de tarefas em duas faixas (avisos de segurança e convite até 100, "esqueci a senha" até 20; tarefas com banco com concorrência 2 e envio com 5; cheia descarta, grava `atividade` se era aviso de segurança e registra o descarte de forma amostrada; toda promessa solta com `.catch`; o desligamento espera com prazo); um teste contra o Mailpit real do `docker-compose`;
  - `modules/email/` (interface `EmailSender`, adaptadores, memória e fila).
  - Critérios: CA2.11, CA6.1, CA6.3, CA6.5 (só o tempo limite e o desvio abaixo); o CA6.2 depende das rotas e é provado na T010.
  - Desvio (T005): o módulo entrega a interface, os adaptadores (Resend e Mailpit por `fetch`, com `MAILPIT_AUTH` opcional e `MP_UI_AUTH` no compose), a memória, os modelos e a `FilaDeTarefas` (duas faixas, tamanho máximo e concorrência por instância, descarte amostrado, falha da tarefa registrada sem derrubar a fila, `fechar` e `esvaziar(prazo)`). Ficam para a T009, onde a fila é ligada ao servidor: as duas instâncias (banco com concorrência 2 e envio com 5), os tamanhos 100 e 20, o `emailEnviado` no log e a gravação em `atividade` do aviso de segurança descartado.
- [x] **`review-gate` do bloco A** (feito em 24/11/2026: os quatro revisores APROVARAM, sem Crítico nem Alto; os Médios e os Baixos baratos foram corrigidos com teste antes, os demais estão distribuídos nas tarefas T006 a T016 abaixo).

## Bloco B: sessões e acesso

- [x] T006 Sessões (feita em 24/11/2026: 30 testes unitários e 19 de integração vistos vermelhos antes, passando; migration `20261124210000_invariantes_de_acesso`, sem drift em relação ao schema):
  - teste antes: criar (token de 256 bits, só o hash), expirar por inatividade (8 h), "manter conectado" (30 dias sem uso), teto de 90 dias e `expira_em = min(...)`, "último uso" no máximo 1 vez por minuto (com mapa em memória e `.catch`), revogar uma e todas as outras, listar só as próprias, leitura do navegador e do sistema de uma lista fechada, atributos e `Max-Age` do cookie;
  - `modules/auth/sessoes.ts` e `__Host-sessao`;
  - migration nova (a de T002 já foi aplicada e não se edita) com os `CHECK`s que o plano chama de invariantes e a T002 não pôs: `sessao.expira_em <= limite_em`, `token.expira_em > criado_em`, `usuario.tentativas_falhas >= 0` e índice único parcial de um só `trocar_email` pendente por pessoa (`WHERE usado_em IS NULL AND invalidado_em IS NULL`), cada um com teste antes (skill `prisma-migration`).
  - Critérios: CA1.4, CA1.14, CA3.4, CA7.5 (parte), CA7.6.
- [x] T007 CSRF e `Origin` (feita em 24/11/2026: 57 testes vistos vermelhos antes, 62 passando; a ligação ao plugin `acesso`, na ordem 401 → 403 papel → 403 origem e token → 400, é da T008):
  - teste antes: rotas públicas só com `Origin`; rotas autenticadas com `Origin` e token; token de outra sessão, sem token e token errado; `Origin` `null`, fora da lista, prefixo, sufixo, outro esquema, outra porta; sem `Origin` com `Referer` de origem exata e sem `Referer`; `timingSafeEqual`;
  - `plugins/csrf.ts` e as subchaves do segredo.
  - Critérios: CA3.6.
- [x] T008 Autenticação e papéis no plugin `acesso` (feita em 24/11/2026: 25 testes de HTTP e 14 de integração vistos vermelhos antes, passando; o `findFirst` com relação do Prisma faz duas idas ao banco, então a consulta é um `JOIN` em SQL parametrizado; os testes antigos da Fase 0 que escreviam em rota pública passaram a mandar a `Origin`, como a RN21 manda):
  - teste antes: sem cookie (`nao_autenticado`), sessão vencida ou apagada (`sessao_expirada`), papel insuficiente (403), papel novo na próxima requisição, usuário desativado cai na hora, sessão de pessoa desativada não autentica mesmo existindo a linha, banco fora (503), ordem 401 → 403 papel → 403 origem e token → 400 corpo, `X-Forwarded-For` não confiável ignorado, a matriz da Fase 0 continua verde;
  - `plugins/acesso.ts` troca a recusa 401 pela conferência real; uma consulta só junta sessão e usuário (verificada pelo evento de consulta do Prisma).
  - Critérios: CA3.1, CA3.2, CA3.3, CA3.4, CA3.5, CA3.12, CA4.8, CA6.4, CA7.11.
- [x] T009 Login, logout, bloqueio, atividade e log de segurança (feita em 24/11/2026: 12 testes unitários da fatia de log e erros, 11 do log de segurança e da atividade, 26 de login e 22 de rotas vistos vermelhos antes; suíte inteira: 724 passando, cobertura 98,1%; o aviso de conta desativada com senha certa e a falha de e-mail do aviso de segurança só vão para o log de segurança):
  - teste antes: credenciais certas e erradas (resposta igual para e-mail inexistente, convidado, excluído, desativado com senha errada e bloqueado, com hash falso em todos), `conta_desativada` só com a senha correta, bloqueio de 5 erros em 15 min por 15 min (401 nas cinco primeiras, 423 da sexta em diante sem calcular hash e igual para inexistente; a tentativa é reservada antes do hash, então no máximo cinco senhas são avaliadas mesmo em paralelo e nenhuma contagem se perde; uma linha de `atividade` por bloqueio), aviso de bloqueio uma vez e depois da resposta, login zera a contagem, dois logins simultâneos, login ao mesmo tempo da desativação (repetido várias vezes e seguido de reativar: nenhuma sessão sobra), sessão nova e apagar a do cookie antigo, `atividade` de sucesso, falha de conta que existe e bloqueio sem dado pessoal, falha de e-mail desconhecido só no log de segurança, o mascarador cobre `link`, `email` e `csrf`;
  - **vindos da T005 e do review-gate A:** a fila de tarefas ligada ao servidor em duas instâncias (banco com concorrência exatamente 2, porque o pool de administração tem 5 conexões; envio com 5), tamanhos 100 e 20, `emailEnviado` no log, e a gravação em `atividade` (`aviso_descartado`) a partir do retorno `false` de `agendar` (o `aoDescartar` é amostrado e não serve para isso), inclusive com a fila fechada no desligamento; `aoFalhar` e `aoDescartar` registram só nome, código e status do erro, nunca a mensagem; o mascarador de log passa a cobrir `link`, `email`, `csrf`, `hash`, `segredo`, `apikey` e `auth` **antes** de qualquer rota logar; o corpo do login com `senha` de no máximo 128 caracteres no Zod, antes da fila de hash; o 503 da fila de hash não conta como tentativa de senha errada; hash falso também para conta sem hash válido, com teste de que o tempo é o mesmo para e-mail inexistente, convidado e excluído; erros `40P01` e `55P03` do banco viram 503 `indisponivel`;
  - **corrigido no review-gate B:** desligamento num hook só (as filas esvaziam antes de o banco fechar); `FilaDeHash.haVaga()` e 503 antes de tocar no banco; a linha de e-mail desconhecido some no 503 por corrida; `conta_bloqueada` em `atividade` gravado direto sob fila cheia (o `login_falha` é best-effort, com `atividade_descartada` no log); `usuarios.repositorio.ts` e `sair()`; `logout` com corpo estrito; chave do limite por IP com o prefixo /64 do IPv6; `csrf_invalido` e `acesso_negado` no log de segurança; cookie do Manter conectado reemitido na renovação; `lock_timeout` de 3 s no pool de administração; testes de `avisos`, `servicos` e desligamento; corrida login × desativação em ordem forçada;
  - `modules/auth/` (login, logout, bloqueio), `modules/atividades/`, `modules/seguranca/` e `plugins/logs.ts`.
  - Critérios: CA1.3, CA1.5, CA2.6, CA3.3, CA3.9, CA4.5, CA4.6, CA4.10, CA5.1, CA5.10 (base), CA7.1, CA7.3, CA7.5, CA7.7, CA7.9 (base), CA7.10.
- [x] **`review-gate` do bloco B** (feito em 24/11/2026, em duas rodadas: na 1ª, segurança e performance APROVARAM e backend e qualidade REPROVARAM por um Alto cada, o desligamento e o código sem teste; corrigido com os Médios em quatro commits; na 2ª, os quatro APROVARAM, sem Crítico, Alto nem Médio que bloqueasse; os Médios e Baixos que sobraram foram corrigidos numa passada final, e o que ficou foi registrado em T011, T012, T014, T015 e T016).

## Bloco C: contas

- [x] T010 Aceitar convite, esqueci e redefinir senha (feita em 25/11/2026: 31 testes do serviço e 13 das rotas vistos vermelhos antes, passando; matriz de autorização com as três rotas; o CA4.3, reenviar o convite enquanto a pessoa aceita o link antigo, ganhou teste no review-gate C, em `credenciais.test.ts`, que é quem reenvia; também: o token de entrada com formato base64url e no máximo 64 caracteres no Zod, antes de calcular o hash; a senha nova com `.max(128)`; consumir o link só depois de travar a linha da pessoa, na ordem de travas do plano; provar o CA6.2):
  - teste antes: convite aceito entra direto; link usado, vencido, de outro tipo, inexistente ou de pessoa desativada ou excluída dá a mesma resposta e não calcula hash; senha fraca não consome o link; duas abas ao mesmo tempo; "esqueci" responde 202 antes de tocar no banco e no e-mail, igual para e-mail que existe ou não, e respeita 3 por hora; redefinir com a conta bloqueada funciona e desbloqueia; redefinir encerra as outras sessões, invalida os outros links, entra direto e avisa depois da resposta; e-mail fora do ar não muda a resposta; aceitar e redefinir ao mesmo tempo da desativação, 20 vezes, sem erro 500 nem sessão sobrando; 10 pedidos simultâneos de "esqueci" geram no máximo 3 e-mails; `atividade` de `convite_aceito` e `senha_redefinida`;
  - `modules/auth/` (rotas e services).
  - Critérios: CA1.2, CA1.6, CA1.6b, CA1.11b, CA2.5, CA2.9, CA4.2, CA4.3, CA5.2, CA5.5, CA5.9, CA6.2, CA6.3, CA7.2, CA7.10.
- [x] T011 Usuários (feita em 25/11/2026: 33 testes do serviço e 62 das rotas vistos vermelhos antes, passando; a matriz de autorização ganhou as oito rotas com os cinco papéis; do review-gate B: ninguém desativa nem exclui a si mesmo, então o cookie do Administrador nunca é o de apagar nessas ações, e um teste confere que agir sobre outra pessoa não mexe no cookie dele; o CA4.3, reenviar o convite enquanto a pessoa aceita o link antigo, ficou coberto pelo consumo atômico da T010 e pelo teste de reenvio, que deixa um só link vivo; o review-gate C apontou que faltava o teste das duas ações ao mesmo tempo, e ele foi escrito) (também: o `nome` não vazio e sem caracteres de formato do Unicode, sem `://` nem `www.`; o e-mail de destino em ASCII estrito antes de entrar no `EmailSender`):
  - teste antes: convidar (link na resposta, `convite_link_exibido` em `atividade`, `emailEnviado`, e-mail repetido inclusive de desativado, só ASCII, nome sem quebra de linha), reenviar, listar (25 por página, filtro, "convite expirado" correto depois da limpeza, sem excluídos, página e situação validadas), editar nome e papel, desativar (sessões e links caem) e reativar (apaga as sessões), desbloquear (com e sem link de senha), excluir (EXCLUIR, varredura sem nome nem e-mail em `usuario`, `token`, `sessao` e `atividade`, id fica, e-mail liberado), ações sobre excluído dão 404, proteções (a si mesmo, último Administrador), dois Administradores se desativando ao mesmo tempo, seis desativações simultâneas sem 503, dois convites para o mesmo e-mail, teto de e-mails por hora, Editor com 403;
  - `modules/usuarios/` com a trava de transação (primeiro, antes de qualquer trava de linha), `lock_timeout` de 3 s e tudo por `tx`.
  - Critérios: CA1.7 a CA1.12, CA1.12b, CA1.15, CA2.2 a CA2.4, CA2.7, CA2.10, CA3.2, CA3.8, CA4.1, CA4.4, CA4.9, CA5.6, CA5.11, CA6.1.
- [x] T012 Minha conta (feita em 25/11/2026: 24 testes do serviço e 32 das rotas vistos vermelhos antes, passando; a matriz de autorização ganhou as sete rotas; do review-gate B, o cookie da troca de senha nunca vira o de apagar, com teste; trocar a senha apaga as outras sessões e o cookie final da resposta é o da sessão atual, nunca um reemitido que contradiga: teste):
  - teste antes: trocar nome; trocar senha (pede a atual, 403 `senha_atual_incorreta`, erros contam no bloqueio, encerra as outras sessões, invalida outros links, avisa); pedir troca de e-mail (exige a senha atual, ausente é 400, errada é 403, e passa pela fila de hash; nada muda até confirmar; aviso ao antigo no pedido e na confirmação; confirmar apaga os tokens pendentes e derruba todas as sessões da pessoa; e-mail já usado dá 409 mesmo se alguém convidou no meio); aparelhos (listar, desconectar um, sair de todos os outros, id de outra pessoa dá 404); campo extra (`papel`, `situacao`, `email`) recusado; teto de e-mails por hora;
  - `modules/minha-conta/`.
  - Critérios: CA1.13, CA1.13b, CA1.13c, CA1.13d, CA1.14, CA2.8, CA3.7, CA3.11, CA4.7, CA5.10, CA5.11.
- [x] T013 Comandos `criar-admin` e `recuperar-admin` (feita em 25/11/2026: 10 testes dos argumentos, 21 do serviço contra o PostgreSQL real e 12 dos comandos rodando como processo, contra um falso Mailpit, vistos vermelhos antes, passando; `criar-admin` com e-mail fora do ar falha com código 1 e a saída nunca traz link, token nem o endereço do banco; scripts `criar-admin` e `recuperar-admin` (e as versões `:prod`, para o `dist/`) no `package.json`):
  - teste antes: `criar-admin` cria o Administrador com convite pendente e o e-mail sai, a saída não mostra link nem senha, e-mail fora do ar faz o comando falhar sem mostrar o link, rodar de novo com o mesmo e-mail reenvia enquanto pendente, e-mail novo com outro convite pendente de Administrador é recusado, Administrador ativo existente é recusado; `recuperar-admin` envia um link de redefinição a um Administrador ativo (nunca senha) e recusa quem não é Administrador ativo; os dois gravam `atividade` com `usuario_id` nulo;
  - `cli/criar-admin.ts`, `cli/recuperar-admin.ts` e os scripts npm correspondentes.
  - Critérios: CA1.1, CA1.16, CA7.7 (comandos), RN2.
- [x] **`review-gate` do bloco C** (1ª rodada em 30/11/2026: backend e performance APROVARAM; segurança REPROVOU por um Alto, trocar ou redefinir a senha não cancelava a troca de e-mail pendente, e qualidade REPROVOU por um Alto, o CA4.3 sem teste. Os dois Altos e os Médios foram corrigidos com teste antes, em commits `f0123a9` a `15aa2d9`: troca de e-mail cancelada (RN15), CA4.3 provado, prazo de 8 s da transação e P2028 em 503, situação ao editar convidado, trava da pessoa no pedido de troca de e-mail, teto de e-mails no desbloqueio com link, escolha do adaptador de e-mail, repositório da instalação, 503 da fila de hash em Minha conta e relógio parado nos testes de rota. Os Baixos que sobraram estão em T014, T016 e T017. Na 2ª rodada, no mesmo dia, os quatro APROVARAM, sem Crítico nem Alto; o único Médio (backend, também Baixo N1 da segurança: trocar a senha ou pedir troca de e-mail seguiam mesmo se a dona trocasse a senha durante o hash) foi corrigido com teste antes em `e644a8b`, e os Baixos estão em T014, T016 e T017. **Mudanças de regra da spec feitas no gate, aprovadas pelo responsável em 30/11/2026:** RN15 e CA1.6b/CA1.13 (trocar ou redefinir a senha cancela a troca de e-mail pendente), CA5.11 (desbloquear com link conta no teto de e-mails), o reenvio do `criar-admin` gravando o nome novo e o CA3.11b novo (sessão conferida depois do hash: se caiu, 401 e nada muda).)

## Fechamento

- [x] T014 Matriz e varreduras (feita em 02/12/2026: 12 testes vistos vermelhos pelo comportamento que faltava, os do limite por IP em Minha conta (3) e os do tipo do P2028 (9); o resto já estava certo e faltava a prova, e cada grupo foi visto vermelho por mutação temporária do código de produção, desfeita depois: matriz (desativado, sessão expirada e sem token CSRF), limite por IP nas rotas públicas (5), varreduras (4), entrada (21 e 17), atividade (4), consultas (1), pelo HTTP (4), CA4.3 com barreira (1), ramos de Minha conta (5), da instalação (3) e dos comandos (3); suíte inteira com cobertura: 1424 testes passando, 98,5% de instruções e 95,0% de ramos, todos os módulos acima de 90%. Ficaram sem teste, por não serem alcançáveis pela API: o `quemAge` sem autenticação em `minha-conta/rotas.ts` (o plugin `acesso` já garante a sessão), o `senhaAtual ?? ""` de `editar` (a ausência já foi recusada antes) e o caso de o comando receber uma rejeição que não é `Error`. A corrida do P2002 em `criar-admin`, listada na T017, foi feita aqui porque a cobertura do módulo pedia. **Mudança de regra aprovada pelo responsável em 02/12/2026:** o limite por IP em `PUT /minha-conta/senha` e no pedido de troca de e-mail, agora na RN22, no CA5.3 e na tabela de rotas do plano):
  - teste antes: **20 rotas × 5 papéis** com o status de cada célula (nas públicas, desativado e expirada iguais a anônimo) e o teste "papel certo, sem CSRF"; varredura que procura hash, token e campo interno em todas as respostas; varredura dos logs (aplicação e segurança) por senha, link, token, cookie, CSRF e e-mail, com e sem erro; campo extra, `__proto__`, limite por IP antes do hash, limites de tamanho e `no-store`; cada ação grava a linha certa em `atividade`;
  - ajusta o que faltar (limite por IP nas rotas marcadas, serializadores);
  - **vindos do review-gate C:** limite por IP ou por pessoa nas duas rotas de Minha conta que calculam hash (`PUT /minha-conta/senha` e `PUT /minha-conta` com `emailNovo`: com a senha certa, um só usuário ocupa o teto global de hashes); contagem de consultas fixada em `GET /usuarios` (autenticação + 1), `GET /minha-conta` e `GET /minha-conta/sessoes`; teste HTTP do CA1.9 (Editor promovido passa a ter 200 em `/usuarios` com a mesma sessão); o aviso "conta bloqueada" conferido no bloqueio por Minha conta; o ramo `cookieAntigo` de aceitar e redefinir pelo HTTP; `src/cli/**` na cobertura, com testes unitários de `executarComando` (códigos 0, 1 e 2 e erro inesperado só com o nome);
  - **vindos da 2ª rodada do review-gate C:** forçar com uma barreira o desfecho "o aceite venceu" no teste do CA4.3 (hoje o reenvio vence quase sempre, porque o aceite calcula o hash antes de travar); limite de cobertura por módulo no `vitest.config.ts` (`src/modules/**` com 90% de ramos; hoje `instalacao` tem 81% e `minha-conta` 87%, e o limite é só global); registrar no log de aplicação o tipo do P2028 (não começou, prazo vencido, transação fechada), porque "transação fechada" é defeito de programação e hoje vira 503 como os outros.
  - Critérios: CA2.8, CA3.10, CA5.3, CA5.4, CA7.6, CA7.7, CA7.8, CA7.9.
- [x] T015 Limpeza periódica (feita em 02/12/2026: 31 testes vistos vermelhos pelo comportamento que faltava (12 da limpeza e do teto, 4 da falha por tabela da D35, 10 do gatilho, da parada e da conferência a cada 1.000, 3 do que o servidor liga e do desligamento e 2 do login, um deles pelo HTTP depois de uma rajada de 503) e 5 provados só por mutação temporária, desfeita depois (link da última hora, link invalidado, exatas 200 mil linhas, linha renovada durante a limpeza e contar depois de parar); suíte inteira com cobertura: 1459 testes passando, 98,53% de instruções e 95,01% de ramos, módulo `limpeza` com 93,75% de ramos. Ficou sem teste, por não ser alcançável, o `?? 0` de `estimarTentativas` (a consulta ao catálogo sempre devolve uma linha ou falha)):
  - teste antes: com 100 mil linhas vencidas (sessões, tokens, `tentativa_desconhecida` e `atividade` de mais de 12 meses), a limpeza roda em lotes pela chave primária (cada lote < 1 s, para quando apaga menos de 5.000, pausa curta, prazo de 60 s) e some só o que venceu (a linha ainda bloqueada fica); passar de 200 mil linhas de `tentativa_desconhecida` limpa os vencidos e alerta, sem nunca parar de criar linha;
  - função de limpeza e o gatilho horário no `server.ts` (com `unref`, parado no desligamento);
  - **bloqueante antes de qualquer merge (review-gate B):** `tentativa_desconhecida` só é limpa aqui, junto com o teto de 200 mil linhas e o alerta `tentativas_desconhecidas_acima_do_limite`; testar o teto depois de uma rajada de 503.
  - Critérios: CA5.7.
- [x] T016 Performance (feita em 05/12/2026; medições de 04/12/2026, no Windows, registradas em `docs/perf/2026-12-04-acesso.md` e `docs/perf/2026-12-04-acesso-explain.md`, com o método em `docs/perf/README.md`: 7 testes vistos vermelhos pelo comportamento que faltava (escritas em `usuario` sem o hash no `RETURNING`; `GET /minha-conta` em autenticação + 1 consulta e sem ler o hash, 2; aceitar convite com 1 consulta antes do hash; desconectar um aparelho e sair de todos os outros sem transação em volta, 2) e 1 provado por mutação temporária, desfeita (o invariante do prazo da transação, agora sem `pg_sleep`). O medidor da Fase 0 não existia (a spec 000 o adiou para a Fase 4) e foi feito aqui, em `api/tests/perf/`, sem pacote novo: API compilada noutro processo com 1, 2 e todas as CPUs fixadas, banco descartável pelo Testcontainers, `pg_stat_statements` e `auto_explain`; 3 rodadas de cada medição. Metas da §5 com a máquina livre: autenticação em 1 consulta e +6 a +12 ms no p95; lista p95 15 a 30 ms; login com 5 simultâneos p95 555 a 753 ms e laço p99 22 a 32 ms; 503 da rajada de 50 com p95 de 13 a 37 ms e nenhum comando SQL nem linha nova por 503; rota pública p95 ≤ 37 ms com 50 logins/s. Não atenderam: com a máquina ocupada (outro programa usando ~2 CPUs), uma rodada de login com p95 de 1.310 ms e 503 da rajada com 121 ms; em fluxo contínuo de 50/s, o p95 do 503 passou de 100 ms numa de seis medições com 1 CPU, e em todas as configurações os 503 de quem esperou a vez na fila de 8 saem com ~2 s (o prazo da fila, previsto no plano). Sem índice, `fillfactor` nem parâmetro novo: nenhuma meta falhou com a máquina livre, os planos ficam abaixo de 1 ms e cada lote da limpeza abaixo de 35 ms. Concorrência de hash: com 2 CPUs, 2 hashes por vez dão 60 a 95% mais logins por segundo, mas a fórmula do plano dá 1 (não mudada; decisão da VPS). **PENDENTE (não há VPS nem imagem de Node registrada):** todas as metas numa VPS Linux com 1, 2 e todas as vCPUs, em especial o 503 com 50 logins simultâneos em rajada e em fluxo contínuo (< 100 ms, zero SQL por 503); `os.availableParallelism()` contra `os.cpus()` no container final; a concorrência de hash 1 contra 2 com 2 vCPUs; o tempo do `crypto.argon2` dentro da API contra o isolado em vCPUs iguais (no Windows, com todas as CPUs, a diferença parece vir dos núcleos de eficiência). Fica para a Fase 4: o prazo de transação próprio do pool público, quando a busca usar transação):
  - medir com o medidor da Fase 0, com 1, 2 e todas as CPUs: autenticação (1 consulta, p95 < 15 ms; 50 mil sessões semeadas e `ANALYZE` antes do `EXPLAIN (ANALYZE, BUFFERS)`), login (p95 < 800 ms com 5 simultâneos, atraso do laço < 50 ms), 50 logins simultâneos (503 em < 100 ms e rota pública com p95 < 300 ms), lista de 100 usuários; salvar os resultados, o `EXPLAIN` da autenticação e o de cada `DELETE` da limpeza (100 mil linhas) em `docs/perf/`;
  - **vindos do review-gate A (mediu o revisor de performance, falta repetir com carga):** `EXPLAIN (ANALYZE, BUFFERS)` de `consumirToken` (UPDATE pelo hash com `EXISTS` em `usuario`), de `consultarLink` e de `contarPedidosNaUltimaHora`; concorrência de hash 1 contra 2 por contagem de CPU (vazão, latência por hash e p95 de login com 5 simultâneos; se 2 não ganhar vazão, o padrão passa a 1 ou vira variável de ambiente); rota pública com p95 < 300 ms enquanto 50 logins por segundo saturam o teto de 10 hashes/s com 1 CPU; `UV_THREADPOOL_SIZE` 4 contra 8 sob carga de login e respostas comprimidas; os `DELETE` em lotes da limpeza (a forma `IN (SELECT ... LIMIT)` varre a tabela inteira por lote: se não ficar confortável com 100 mil linhas, trocar por `USING` ou `ctid`); `n_tup_hot_upd / n_tup_upd` de `sessao` e `usuario` (se baixo, `fillfactor` de 85 a 90); índice parcial `token(usuario_id, tipo) WHERE usado_em IS NULL AND invalidado_em IS NULL` só se a invalidação ficar cara com a limpeza horária rodando;
  - **vindos do review-gate B (a reserva síncrona da vaga já foi feita; falta medir):** o 503 com 50 logins simultâneos medido com 1, 2 e todas as CPUs, **numa VPS Linux** (meta: menos de 100 ms em rajada e em fluxo contínuo, com zero comandos SQL por 503; na máquina de desenvolvimento a rajada media 100 a 230 ms antes da reserva síncrona); o tempo do `crypto.argon2` dentro do servidor contra o isolado (com todas as CPUs foi 2× mais lento no Windows, sem explicação); `os.availableParallelism()` contra `os.cpus()` no container final; o p95 de uma rota pública COM acesso ao banco enquanto o login satura os hashes; o login legítimo com 20 simultâneos e o 503 que ele recebe; zero linhas novas em `tentativa_desconhecida` depois de uma rajada de 503; o `EXPLAIN` da autenticação com 20 simultâneas (o planejador usa `Hash Join` com `Seq Scan` em `usuario` enquanto há dezenas de linhas, e `Nested Loop` pela chave só com a tabela maior: registrar); o p95 de uma rota pública enquanto o login satura os hashes, com `UV_THREADPOOL_SIZE` 4 contra 8; contar as consultas por requisição autenticada (1 de autenticação e 0 a 1 de "último uso" por minuto);
  - **vindos do review-gate C (medido pelo revisor com 50 mil tokens e 505 mil linhas de `atividade`):** `EXPLAIN (ANALYZE, BUFFERS)` de `listarPagina` com e sem filtro (com filtro o `CASE` com `EXISTS` roda duas vezes; sem filtro vira `Seq Scan` em `token`: medir com o volume que sobra depois da limpeza e, se pesar, `WITH base AS MATERIALIZED` ou `LEFT JOIN LATERAL`), de `contarEnviosDe` (filtra por pessoa depois do índice de `criado_em`; incluir na tabela de índices do `plan.md` e antecipar `atividade(usuario_id, criado_em)` se a Fase 3 gravar uma atividade por produto) e de `trabalhoDoEsqueci`; desativar e excluir disputando a trava com as 5 conexões ocupadas (503, nunca 500); p95 de `POST /usuarios` com o e-mail lento; `update` do Prisma sem `select` (devolve a linha inteira, inclusive o hash: `select: { id: true }`); `GET /minha-conta` com 3 consultas e `lerMinhaLinha` lendo o hash sem precisar; `consultarLink` + `buscarPorId` em 2 consultas antes do hash; transação interativa em volta de um `DELETE` só (`desconectarSessao`, `sairDeTodosOsOutros`); da 2ª rodada: prazo de transação próprio e menor para o pool público quando a busca (Fase 4) usar transação (hoje os dois clientes têm 8 s), e o teste do prazo de transação de `banco.test.ts` sem os ~5,6 s de `pg_sleep` (conferir o invariante dos prazos sem esperar, ou uma espera só);
  - ajustar índice ou parâmetro só se uma meta falhar (com o motivo registrado).
  - Critérios: §5 da spec.
- [ ] T017 Documentação e fechamento:
  - `docs/aplicacao/api-acesso.md` (o quê, como e por quê), `api/README.md`, `api/CHANGELOG.md`, `api/.env.example`, `docs/decisoes-em-aberto.md`;
  - **vindos do review-gate C (Baixos de código, sem mudança de comportamento salvo onde dito):** os comandos `criar-admin` e `recuperar-admin` (e `:prod`) no `api/README.md` e na tabela do `api/CLAUDE.md`; as checagens de "último Administrador" em `usuarios/servico.ts` que nunca disparam (quem age já é um Administrador ativo diferente do alvo): comentário de defesa em profundidade ou remoção; dependências declaradas e não usadas em Minha conta (`email`, `ligacoes`, filas); duplicação entre os arquivos de rotas (limite do corpo, `rateLimit` por IP, `quemAge`, esquema do usuário) e das constantes de tempo (`shared/tempo.ts`), e `ligacoesDaAdmin` montado uma vez; o `CASE` da situação derivada em três lugares; os `as` de `usuarios/rotas.ts` (`as const satisfies`); a regra "Este já é o seu e-mail" (409) sem fonte na spec, para `docs/decisoes-em-aberto.md`; `POST /confirmar-troca-email` apaga o cookie do navegador mesmo se a sessão ali for de outra pessoa, e o 409 aponta o campo `emailNovo`, que não existe nesse corpo; o teto de e-mails da troca de e-mail conferido só depois do hash (checagem barata antes); o P2002 de corrida em `criar-admin` sem teste (feito na T014); da 2ª rodada: `instalacao/servico.ts` importa `emailEmUso` e `gravarNome` do repositório de Minha conta (levar para `instalacao.repositorio.ts` ou para o de usuários) e nomes de teste que citam "review C" em vez da regra que provam (`banco.test.ts`, `adaptadores.test.ts`);
  - **`review-gate` da fase inteira**, com os quatro revisores, e correção de todo Crítico e Alto.

## Verificação

- [ ] Cobertura ≥ 90% em `src/modules/**`, `src/plugins/**` e `src/shared/**`.
- [ ] Matriz de autorização verde (20 rotas × 5 papéis).
- [ ] `review-gate` da Fase 1 aprovado (sem Crítico nem Alto).
- [ ] `npm audit` sem alto nem crítico e nenhum pacote novo no lockfile.
- [ ] `README`, `.env.example`, `docs/` e `CHANGELOG.md` atualizados.

## Cobertura dos critérios (todo critério tem tarefa)

| Critérios | Tarefa |
|---|---|
| CA1.1, CA1.16 | T013 |
| CA1.2 | T010 |
| CA1.3, CA1.5 | T009 |
| CA1.4 | T006 |
| CA1.6, CA1.6b | T010 (CA1.6b também T004) |
| CA1.7 a CA1.12, CA1.12b, CA1.15 | T011 |
| CA1.11b | T010 |
| CA1.13, CA1.13b, CA1.13c, CA1.13d | T012 |
| CA1.14 | T012 (também T006) |
| CA2.1 | T003 |
| CA2.2, CA2.3 | T002, T011 |
| CA2.4, CA2.7, CA2.10 | T011 |
| CA2.5, CA2.9 | T004, T010 |
| CA2.6 | T009 |
| CA2.8 | T012, T014 |
| CA2.11 | T005 |
| CA3.1 a CA3.5, CA3.12 | T008 (CA3.3 também T009; CA3.4 também T006) |
| CA3.6 | T007 |
| CA3.7, CA3.11 | T012 |
| CA3.11b | T012 (teste escrito no review-gate C, em `minha-conta.test.ts`) |
| CA3.8 | T011 |
| CA3.9 | T009 |
| CA3.10 | T014 |
| CA4.1, CA4.4, CA4.9 | T011 |
| CA4.2 | T004, T010 |
| CA4.3 | T010 (teste escrito no review-gate C, em `credenciais.test.ts`) |
| CA4.5, CA4.6, CA4.10 | T009 |
| CA4.11 | T010, T011 |
| CA4.7 | T012 |
| CA4.8 | T008 |
| CA5.1 | T009 |
| CA5.2 | T010 |
| CA5.3, CA5.4 | T014 (CA5.4 também T003) |
| CA5.5 | T004, T010 |
| CA5.6 | T011 |
| CA5.7 | T015 |
| CA5.8 | T003 |
| CA5.9 | T010 |
| CA5.10 | T009, T012 |
| CA5.11 | T011, T012 |
| CA6.1 | T005, T011 |
| CA6.2, CA6.3 | T005, T010 |
| CA6.4 | T008 |
| CA6.5 | T005 |
| CA7.1, CA7.3 | T003, T009 |
| CA7.2 | T010 |
| CA7.4 | T004 |
| CA7.5 | T006, T009 |
| CA7.6 | T006, T014 |
| CA7.7 | T009, T013, T014 |
| CA7.8 | T014 |
| CA7.9 | T009, T014 |
| CA7.10 | T009, T010 |
| CA7.11 | T008 |

## Desvios registrados

| Tarefa | O que mudou | Por quê |
|---|---|---|
| todas | Teste e código na mesma tarefa, em vez de duas tarefas separadas por critério | Decisão R11 (23/11/2026): menos tarefas, mesmo rigor; o teste continua sendo escrito e visto falhar antes do código. |
| T014 | Em `PUT /minha-conta`, o limite por IP roda no `preHandler` e só vale para o pedido com `emailNovo` (trocar só o nome fica livre); nessa rota o `LIMITE_IGNORAR_IPS` não se aplica | O achado do review-gate C era sobre as rotas que calculam hash; no `onRequest` o corpo ainda não foi lido. O `allowList` da rota substitui o global, e a lista só serve à medição de performance. |
| T014 | `src/cli/criar-admin.ts` e `src/cli/recuperar-admin.ts` ficam fora da cobertura (o resto de `src/cli/` entra) | São portas de entrada de processo, como o `server.ts`: só ligam as peças e rodam como processo em `comandos.test.ts`, que a cobertura do v8 não mede. |
| T014 | A corrida do P2002 em `criar-admin` ganhou teste aqui, e não na T017 | O limite de cobertura por módulo da instalação pedia o ramo. |
| T015 | O lote é escolhido numa CTE materializada com `FOR UPDATE SKIP LOCKED` antes do `DELETE … WHERE id IN (…)`, em vez do `IN (SELECT … LIMIT)` direto | A forma direta espera a trava de uma linha em uso (o teste parava em 55P03) e, quando a espera termina, apaga a linha recém-renovada (visto por mutação). |
| T015 | A limpeza fica em `modules/limpeza/`, e não em `modules/atividades/` (plano §4) | Limpa quatro tabelas, não só `atividade`. |
| T015 | O gatilho é ligado no `servidor.ts` (que o `server.ts` chama), depois de abrir a porta | É onde o app nasce e onde dá para testar; o `server.ts` só trata os sinais. A primeira limpeza roda uma hora depois de subir. |
| T015 | A conferência do teto conta a primeira falha de cada e-mail desconhecido, e não só o `INSERT` | Uma linha vencida que recomeça também conta: no máximo, confere-se um pouco antes das 1.000 inserções, e a consulta de reserva não muda. |
| T016 | O medidor de performance foi construído nesta tarefa (`api/tests/perf/`), e cada medição sobe o próprio PostgreSQL pelo Testcontainers, com a imagem e as configurações do `docker-compose.yml`, em vez de usar o banco do compose | A spec 000 adiou o medidor para a Fase 4, e a T016 o usa; o banco de desenvolvimento do responsável não pode ser apagado nem semeado. |
| T016 | Medido no Windows (1, 2 e 28 CPUs fixadas por afinidade), não numa VPS Linux; o que a tarefa pede na VPS ou no container final ficou PENDENTE | Não há VPS, e não há imagem do Node registrada para rodar a API num container. |

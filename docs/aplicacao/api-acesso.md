# API do catálogo: acesso e usuários (Fase 1, spec 002)

O que existe, como funciona e por quê. Este documento cresceu junto com o código (uma seção por tarefa) e foi consolidado na T017. As regras estão em `specs/002-acesso-e-usuarios/` (spec, plano e tarefas) e as decisões em `docs/decisoes-em-aberto.md` (D21 a D36, R12).

**Estado (05/12/2026):** a fase está implementada. Os blocos A (T001 a T005: configuração, tabelas, senhas, tokens e e-mail), B (T006 a T009: sessões, CSRF, autenticação, login e logout) e C (T010 a T013: links dos e-mails, usuários, Minha conta e comandos de instalação) foram aprovados pelos quatro revisores; o fechamento (T014 matriz e varreduras, T015 limpeza, T016 performance e a parte de código e documentação da T017) também está feito. Falta o review-gate da fase inteira; depois dele, a fase vai para a `main` por PR, mesclada sozinha com o CI verde e a aprovação de um `revisor-de-pr` independente, sem memória da conversa (R12). Ficam pendentes as medições numa VPS Linux (T016), que ainda não existe.

**Mudanças de regra aprovadas pelo responsável durante a fase:** trocar ou redefinir a senha cancela a troca de e-mail pendente (RN15, CA1.6b, CA1.13); desbloquear com link de senha conta no teto de e-mails por hora (CA5.11); a sessão de quem troca a senha ou pede a troca de e-mail é conferida de novo depois do hash (CA3.11b); o limite por IP vale também para trocar a senha e pedir a troca de e-mail (RN22, CA5.3); o que fazer quando a limpeza falha (D35); e a PR e o merge automáticos no fim da fase (R12).

## Configuração de acesso (T001)

`api/src/config/env.ts` ganhou as variáveis do acesso. O `api/.env.example` documenta todas (um teste exige isso) e a API não sobe com valor inválido; a mensagem cita só o nome da variável, nunca o valor.

| Variável | Regra | Padrão |
|---|---|---|
| `SEGREDO_DA_APLICACAO` | obrigatória; base64 de pelo menos 32 bytes; deriva as chaves do CSRF e do bloqueio por e-mail desconhecido | nenhum |
| `URL_DA_ADMIN` | base dos links dos e-mails, sem barra no fim; `https` (`http://localhost` só em `development`) | nenhum |
| `ORIGENS_DA_ADMIN` | origens exatas de onde a administração chama a API; subconjunto de `CORS_ORIGENS`; obrigatória fora de teste | nenhuma |
| `EMAIL_PROVEDOR` | `mailpit` (só fora de produção) ou `resend` | `mailpit` |
| `EMAIL_REMETENTE` | e-mail | `nao-responda@bahiafalcao.com.br` |
| `RESEND_API_KEY` | obrigatória com `resend`; segredo, nunca em log nem resposta | nenhuma |
| `MAILPIT_URL` / `MAILPIT_AUTH` | URL do Mailpit local / `usuario:senha` opcional (o compose lê a mesma variável em `MP_UI_AUTH`) | `http://127.0.0.1:8025` / sem senha |
| `SESSAO_INATIVIDADE_MIN` / `SESSAO_LEMBRAR_DIAS` / `SESSAO_TETO_DIAS` | sessão sem uso / com "Manter conectado" / limite absoluto | 480 / 30 / 90 |
| `CONVITE_DIAS` / `LINK_SENHA_MIN` / `LINK_EMAIL_MIN` | validade dos links | 7 / 60 / 60 |
| `SENHA_MINIMO` | tamanho mínimo da senha (8 a 64) | 8 |
| `BLOQUEIO_TENTATIVAS` / `BLOQUEIO_JANELA_MIN` / `BLOQUEIO_PAUSA_MIN` | erros que bloqueiam / janela de contagem / pausa | 5 / 15 / 15 |
| `LIMITE_ACESSO_POR_IP` / `LIMITE_HASHES_POR_SEGUNDO` / `LIMITE_EMAILS_POR_HORA` | tentativas de acesso por IP e por minuto / teto global de hashes por segundo (mínimo 8) / e-mails por hora | 20 / 10 / 20 |
| `UV_THREADPOOL_SIZE` | **não é lida pela API**: o Node a lê no início. Com valor menor que 8, o boot registra um aviso, porque o hash de senha divide as threads com DNS e arquivos | 8 no `.env.example` |

**Gerar o segredo:** `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`. O valor de exemplo é vazio de propósito: a API recusa subir sem um segredo de verdade.

## Tabelas (T002)

Migration `20261124200000_usuarios_e_sessoes` (com rollback documentado): `usuario`, `token`, `sessao`, `atividade` e `tentativa_desconhecida`.

- **Regras no banco, além da aplicação:** e-mail sempre em minúsculas e único, usuário excluído sem nome nem e-mail (LGPD), senha presente só para quem já tem senha, e-mail novo só no token de troca, tamanhos máximos de cada campo.
- **Só os índices que uma consulta usa:** e-mail, hash do token, hash da sessão, token por pessoa/tipo/data (conta pedidos por hora), sessão por pessoa, atividade por data e tentativa desconhecida por data.
- **Histórico sobrevive:** `atividade` não tem cascata (a pessoa nunca é apagada de verdade); `token` e `sessao` têm.

## Senhas e fila de hash (T003)

`api/src/modules/auth/senha.ts` e `fila-de-hash.ts`.

- **Argon2id nativo do Node 26** (`crypto.argon2`: 64 MiB, 3 passes, 1 thread, cerca de 105 ms), no formato PHC. Sem pacote novo. `precisaDeNovoHash` indica quando os parâmetros guardados ficaram para trás.
- **Regras da senha:** mínimo configurável, letra e número, diferente do e-mail, fora de uma lista de 21.433 senhas comuns (fonte, licença e SHA-256 em `docs/dependencias.md`), no máximo 128 caracteres. Tudo em Unicode normalizado (NFKC), então a mesma senha digitada de outro jeito vale igual.
- **Hash falso** com os mesmos parâmetros: e-mail que não existe gasta o mesmo tempo de um que existe.
- **Fila de hash:** o hash é caro (CPU e 64 MiB), então uma permissão por hash (liberada em `finally`), concorrência por CPU, fila de 8, espera de no máximo 2 s e um teto global por segundo. Passou disso, responde 503 `indisponivel` com `Retry-After`, sem calcular nada. Assim uma enxurrada de logins falsos não derruba o servidor.

## Tokens de e-mail (T004)

`api/src/modules/auth/tokens.ts`: convite, redefinição de senha e troca de e-mail.

- 256 bits aleatórios em base64url; o banco guarda só o SHA-256. Como o token é achado pelo hash de um segredo de 256 bits, não há comparação parcial: não há ataque de tempo.
- **Uso único e atômico:** um `UPDATE` decide quem usa primeiro, só antes de `expira_em` e só se a pessoa está no estado certo (convidada para o convite; ativa para redefinir e trocar e-mail). Link de quem foi desativado ou excluído depois da emissão não vale. A resposta é a mesma para link inexistente, vencido, usado ou de pessoa em outro estado.
- **Reenviar invalida os anteriores marcando `invalidado_em`**, sem apagar, porque a contagem de pedidos por hora (3 por hora no "esqueci a senha") lê `criado_em`.
- `consultarLink` confere se o link vale **antes** de qualquer hash, sem gastá-lo: link falso não custa um hash de 100 ms. Desde a T016 ele devolve também a dona do link (nome, e-mail, papel e criação), numa consulta só com `usuario`.
- As funções que gravam (`emitirToken`, `consumirToken`, invalidar e apagar) só aceitam uma transação. Quem chama trava a linha da pessoa antes (ordem de travas do plano); `emitirToken` não confere a situação da pessoa.

## E-mail e fila de tarefas (T005)

`api/src/modules/email/`.

- **`EmailSender`** é a única coisa que o resto da API conhece: `enviar({ para, assunto, texto })`. Adaptadores por HTTP com `fetch`, sem pacote novo: **Resend** (produção) e **Mailpit** (local, com `MAILPIT_AUTH` opcional e testado contra o Mailpit de verdade). Há também o `EmailDeMemoria`, para os testes.
- **Defesas do envio:** tempo limite de 5 s, sem seguir redirecionamento, corpo da resposta sempre solto (o socket volta ao pool) e erro de mensagem fixa, que nunca repete chave, endereço nem texto.
- **Modelos de texto puro** (`modelos.ts`): convite, redefinição, confirmação da troca, aviso de senha alterada, de conta bloqueada e os dois avisos ao endereço antigo da troca. O nome da pessoa só vai no corpo (nunca no assunto), em uma linha e sem caracteres de controle ou de formatação. O token vai no fragmento do link (`#token=`), que não chega a servidor, log nem cabeçalho `Referer`. Nos avisos ao endereço antigo o e-mail novo aparece mascarado (`n***@exemplo.com`), para o dono do endereço antigo reconhecer a troca sem que o aviso entregue o endereço novo (D34).
- **`FilaDeTarefas`:** e-mails e avisos saem **fora da requisição**. Duas faixas (avisos de segurança e "esqueci a senha") com vez alternada, para uma enxurrada de pedidos de senha nunca segurar um aviso de segurança. Cada faixa tem tamanho máximo; cheia, descarta e o descarte vai ao log amostrado (uma linha por intervalo, com a contagem). Uma tarefa que falha, ou um callback de log que falha, não derruba a fila nem o processo. `fechar` e `esvaziar(prazo)` servem ao desligamento.
- **Ligada ao servidor na T009** (`modules/auth/servicos.ts`): as duas instâncias (tarefas de banco com concorrência 2 e envio com 5), os tamanhos 100 e 20, o registro do envio no log de segurança e a gravação em `atividade` do aviso descartado.

## Sessões (T006)

`api/src/modules/auth/sessoes.ts` (regra) e `sessoes.repositorio.ts` (Prisma). Ainda sem rotas: o login (T009) e a autenticação (T008) usam estas funções.

- **Token opaco de 256 bits** no cookie `__Host-sessao`; o banco guarda só o SHA-256. Cada login cria um token novo (nunca se reaproveita o que o cliente mandou, CA7.5). Revogar é apagar a linha: uma, "todas as outras" (Aparelhos) ou todas (troca de senha, desativação).
- **Validade:** `expira_em = min(agora + janela, limite_em)`, com janela de 8 h sem uso (30 dias no "Manter conectado") e teto de 90 dias desde o login, que a renovação nunca ultrapassa. O banco também recusa `expira_em > limite_em`.
- **Cookie:** `HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/` e sem `Domain` (o prefixo `__Host-` exige isso). Sem "Manter conectado" é cookie de sessão (some ao fechar o navegador); com ele, o `Max-Age` é o tempo que resta. Para apagar, os mesmos atributos com `Max-Age=0`.
- **"Último uso":** gravado, junto com a renovação da validade, no máximo uma vez por minuto por sessão (`RegistroDeUsoDaSessao`, um mapa em memória com tamanho máximo, que aceita relógio que recua). Escrita que falha nunca derruba a requisição: `tocarSessao` não lança, avisa só o nome do erro e libera a próxima tentativa. Por isso a validade real pode ficar até 1 minuto menor que a ideal, nunca maior.
- **Aparelhos:** navegador (Chrome, Edge, Firefox, Opera, Safari) e sistema (Windows, macOS, iOS, Android, Linux) vêm de uma **lista fechada**; o que não se reconhece vira "Outro" e o texto bruto do cabeçalho nunca é guardado. A lista mostra só as sessões vivas da própria pessoa, com navegador, sistema e último uso (sem hash, token nem IP).

### Invariantes no banco (migration `20261124210000_invariantes_de_acesso`)

Vieram do review-gate do bloco A; a migration anterior já estava aplicada e não se edita. Todas têm teste: `sessao.expira_em <= limite_em`, `token.expira_em > criado_em`, `usuario.tentativas_falhas >= 0` e um índice único parcial que permite **um só link de troca de e-mail pendente por pessoa** (dois pedidos ao mesmo tempo têm um só vencedor). O índice parcial não existe no schema do Prisma e, mesmo assim, o `prisma migrate diff` não acusa diferença.

## CSRF e Origin (T007)

`api/src/plugins/csrf.ts`, sem pacote. A ligação às rotas (na ordem 401 → 403 de papel → 403 de origem e token → 400, CA3.12) é feita na T008, dentro do plugin `acesso`; aqui estão as peças, já testadas.

- **Rotas públicas de escrita** (login, logout, esqueci a senha, redefinir, aceitar convite, confirmar troca): só a `Origin`. O login não tem sessão, então não há o que amarrar a um token.
- **Rotas autenticadas de escrita:** a `Origin` **e** o cabeçalho `x-csrf-token`, que é o HMAC do id da sessão com uma subchave do segredo (`derivarSubchaves`: uma chave para o CSRF e outra para o identificador do e-mail desconhecido, para uma chave nunca servir dois usos). Como é derivado, o token pode ser devolvido a qualquer momento (`GET /minha-conta`) sem ser guardado, e só vale para aquela sessão; trocar o segredo o invalida. A comparação é em tempo constante.
- **`Origin`:** tem de ser exatamente uma das `ORIGENS_DA_ADMIN` (comparação de texto inteiro, nunca prefixo). `null`, vazia, prefixo, sufixo, subdomínio, outro esquema, outra porta, caminho, credenciais, maiúsculas e cabeçalho repetido são recusados. Uma `Origin` errada não é salva por um `Referer` certo. Sem `Origin`, vale o `Referer` lido como endereço (a origem dele tem de ser exata; o caminho não importa). Sem nenhuma origem configurada, **recusa tudo**: faltar configuração nunca deixa a porta aberta.
- **A resposta é sempre a mesma:** 403 `csrf_invalido`, sem dizer qual origem era a esperada nem qual dos dois testes falhou.

## Autenticação e papéis no plugin `acesso` (T008)

`api/src/plugins/acesso.ts` (a regra) e `api/src/modules/auth/autenticacao.ts` (quem é a pessoa do cookie). O plugin continua exigindo que toda rota declare `config.acesso` e o schema de resposta; o que mudou é que a rota que não é pública deixou de responder sempre 401 e passou a conferir de verdade.

**A ordem das respostas (CA3.12)**, toda no `preParsing`, antes de ler o corpo:

1. **401** `nao_autenticado` (sem cookie) ou `sessao_expirada` (cookie que não vale);
2. **403** `sem_permissao` (o papel não alcança a rota);
3. **403** `csrf_invalido` (escrita: `Origin` e, nas autenticadas, o token anti-CSRF);
4. **400** `validacao` (o corpo, que o Fastify valida depois).

Quem não tem acesso não gasta a leitura do corpo, e as respostas 401 e 403 saem com os cabeçalhos de segurança, o CORS e o `x-request-id` das demais.

- **Papéis:** o administrador alcança tudo; o editor alcança `logado` e `editor`. **Escrita pública** (login, logout, esqueci, redefinir, aceitar convite, confirmar troca) confere só a `Origin`.
- **Uma consulta só por requisição:** um `SELECT` com `JOIN` entre `sessao` e `usuario` (usa o índice de `sessao(token_hash)` e a chave de `usuario`). Só devolve se a sessão não venceu **e** a pessoa está `ativa`: desativar ou excluir alguém derruba a sessão dela na próxima requisição, mesmo com a linha existindo (CA3.3, CA4.8). O papel vem da consulta a cada vez, sem cache: papel novo vale na próxima requisição (CA3.5). O Prisma, com `findFirst` e relação, faria duas idas ao banco; por isso a consulta é SQL parametrizado.
- **Cookie impossível nem chega ao banco:** o token tem sempre 43 caracteres base64url; qualquer outra coisa é recusada antes de calcular o hash ou consultar.
- **Renovação sem esperar:** depois de autenticar, a validade e o "último uso" são gravados sem a requisição esperar, no máximo uma vez por minuto (T006).
- **A rota enxerga** `pedido.autenticacao`, com `sessao` (id, validade) e `usuario` (**só** id, nome, e-mail e papel; nunca o hash da senha).
- **Falha fechado:** sem um autenticador configurado, nenhuma sessão vale. Banco fora do ar na hora de autenticar responde 503 `indisponivel`, sem detalhe interno (CA6.4).
- **IP:** `X-Forwarded-For` de quem não é proxy confiável é ignorado; vale o endereço da conexão (CA7.11).

## Login, logout, bloqueio, atividade e log de segurança (T009)

`api/src/modules/auth/` (`login.ts`, `bloqueio.ts`, `avisos.ts`, `rotas.ts`, `servicos.ts`), `modules/atividades/` e `modules/seguranca/`. Rotas: `POST /api/admin/login` e `POST /api/admin/logout`, só JSON, corpo de até 10 KB, entrada `.strict()` e saída por schema.

**A ordem do login (RN12):** 1) bloqueio, 2) senha, 3) situação.

- **A tentativa é reservada antes do hash**, por um único `UPDATE` atômico (para e-mail que não existe, `INSERT ... ON CONFLICT`). Por isso oito senhas erradas ao mesmo tempo ganham no máximo cinco palpites e nenhuma contagem se perde. Da sexta em diante a resposta é **423** `conta_bloqueada`, **sem calcular hash**, até com a senha certa; a pausa é de 15 minutos e erros fora da janela de 15 minutos não se somam.
- **O bloqueio também vale para e-mail que não existe** (tabela `tentativa_desconhecida`, chave = HMAC do e-mail com uma subchave própria; o e-mail nunca é guardado). A resposta 423 é idêntica para quem existe e para quem não existe.
- **Hash falso em todo caminho sem hash válido** (e-mail inexistente, convite pendente), pela mesma fila de hash: o tempo e o trabalho são os do caso real. A resposta é a mesma para e-mail que não existe, convite pendente e conta desativada com senha errada: 401 `credenciais_invalidas`. "Conta desativada" (403) só aparece **depois** de a senha estar certa.
- **Fila de hash cheia (503) não conta como senha errada:** a tentativa reservada volta. Nenhuma conexão do banco fica aberta durante o hash.
- **Sucesso:** um `UPDATE` que zera a contagem e **só casa com a pessoa ativa** (se uma desativação está em andamento, ele espera e reavalia: nenhuma sessão nasce para conta desativada, nem ressuscita ao reativar). Apaga a sessão do cookie antigo, cria sessão com token novo (nunca se reaproveita o que o cliente mandou), grava o último acesso e a atividade `login`. Dois logins ao mesmo tempo criam duas sessões.
- **Resposta:** `{ usuario, csrfToken }` (usuário só com `id`, `nome`, `email`, `papel`, `situacao`, `ultimoAcesso`, `criadoEm`) e o cookie `__Host-sessao`.
- **Logout:** apaga só a sessão do cookie e limpa o cookie; sair é sempre possível (204 também sem sessão ou com cookie qualquer). Só confere a `Origin`.
- **Limite por IP** (`LIMITE_ACESSO_POR_IP`, 20 por 15 minutos) no login, antes de qualquer hash: 429.

**Depois da resposta, pela fila de tarefas:** o registro `login_falha`, o registro `conta_bloqueada` (uma linha por bloqueio, não por tentativa) e o aviso por e-mail "sua conta foi bloqueada" (uma vez por bloqueio). Falha de e-mail nunca vira erro de quem fez a ação. Se a fila está cheia ou fechada, o aviso é descartado e o rastro fica em `atividade` (`aviso_descartado`) e no log de segurança.

**`atividade` (RN25):** quem, quando, o quê e o IP; o `resumo` é um JSON curto e estruturado, sem nome, e-mail, senha, token nem link. Falha de login de e-mail desconhecido **não** vai para `atividade`, só para o log de segurança.

**Log de segurança (RN27):** um logger filho com `canal: "seguranca"`, só com uma lista permitida de campos (evento, IP, id da requisição, id da pessoa e `ident`, um HMAC do e-mail). O mascarador de log passou a esconder também `link`, `email`, `csrf`, `hash`, `segredo`, `apikey` e `auth`. Os erros `40P01` (deadlock) e `55P03` (`lock_timeout`) do PostgreSQL viram 503.

**Filas de segundo plano** (`servicos.ts`): uma para tarefas que usam o banco (concorrência 2, porque o pool de administração tem 5 conexões) e outra para envio de e-mail (concorrência 5); cada uma com duas faixas (avisos e convites, até 100; "esqueci a senha", até 20). No desligamento a API para de aceitar tarefas e espera até 5 s as pendentes, antes de fechar o banco.

## Correções do review-gate do bloco B

Os quatro revisores olharam T006 a T009; segurança e performance aprovaram, backend e qualidade reprovaram (um Alto cada). Tudo o que era Alto ou Médio foi corrigido, com teste antes, em quatro commits.

**Desligamento (Alto).** O Fastify roda os hooks `onClose` na ordem **inversa** da do registro, então o hook que fechava o banco rodava antes do que esvaziava as filas, e os registros de atividade e os avisos pendentes falhavam em silêncio no desligamento normal. Agora é **um hook só**: para de aceitar tarefas, espera as filas (prazo de 5 s) e só então fecha o banco. Teste de integração: um registro agendado e ainda em andamento ao desligar é gravado.

**503 do login sem custo.** Antes de tocar no banco, o login **reserva a vaga** na fila de hash, de forma síncrona (`FilaDeHash.reservarVaga()` devolve um bilhete; `executar` o consome; quem desiste antes, por 423 ou erro, o libera). Numa rajada de 50 pedidos simultâneos, só os que cabem (permissões, fila e fichas por segundo) ganham bilhete e vão ao banco; os outros recebem 503 **sem nenhuma ida ao banco**, sem reservar tentativa nem criar linha de e-mail desconhecido. (Uma pergunta apenas consultiva, `haVaga()`, deixava passar os 50 de uma vez e ainda custava 4 idas ao banco por 503.) Como a reserva já conta a capacidade, a devolução por corrida deixou de ser o caminho normal: quando acontece, só desfaz o bloqueio se foi a **própria** reserva que bloqueou, e apaga a linha de e-mail desconhecido que voltou a zero (primeiro o `UPDATE`, depois o `DELETE`, para duas devoluções ao mesmo tempo não deixarem a linha). Se nem a devolução couber (pool esgotado), o evento `tentativa_nao_devolvida` fica no log de segurança. O 503 de porta cheia entra no log de segurança de forma amostrada (`hash_sem_vaga`, uma linha por segundo, com a contagem).

**Auditoria sob fila cheia.** O registro `login_falha` em `atividade` é *best-effort* (fila do banco cheia: descartado, com o evento `atividade_descartada` no log de segurança). O registro `conta_bloqueada`, que é a trilha de auditoria (uma linha por bloqueio, só de conta que existe, no máximo um a cada pausa), é gravado **direto** quando a fila está cheia. O rastro de um aviso descartado também passa pela fila do banco, nunca direto no pool de 5 conexões. Decisão registrada em D33.

**Camadas.** O acesso a dados do login foi para `usuarios.repositorio.ts` e `sessoes.repositorio.ts`; o serviço de login ganhou `sair(cookie)` e a rota de logout não fala mais com o Prisma. `POST /logout` recusa corpo com campo desconhecido. O serviço de segurança não importa Fastify (interface mínima de logger).

**Limite por IP.** A chave do limite (geral e do login) usa o prefixo **/64** para IPv6: quem tem um bloco inteiro troca de endereço a cada pedido e, pelo endereço completo, contornaria o limite. IPv4 mapeado em IPv6 vale como IPv4.

**Log de segurança.** Origem ou token CSRF recusados (`csrf_invalido`) e papel que não alcança a rota (`acesso_negado`) passam a ser registrados com IP, requisição e pessoa, nunca com a `Origin`, o token ou o cookie.

**Cookie do "Manter conectado".** Quando a sessão é renovada (no máximo uma vez por minuto), o cookie é reemitido com o `Max-Age` que resta (perto do teto de 90 dias, o que resta até o teto). Antes o navegador o descartava 30 dias depois do login, mesmo para quem usa todo dia (contra o CA1.4).

**Desligamento com pendências.** Se o prazo de 5 s estourar com trabalho sobrando, o evento `fila_pendente_no_desligamento` fica no log de segurança. O evento `fila_cheia` diz também qual fila descartou (`banco` ou `envio`). A concorrência de hash usa `os.availableParallelism()`, que respeita o limite de CPU de um container.

**Pool de administração.** `lock_timeout` de 3 s: quem espera uma trava de linha (login, desativação) desiste em vez de segurar uma das 5 conexões; o erro `55P03` (assim como o `40P01`, deadlock) vira 503.

### Riscos aceitos e registrados

- **Janela fixa do bloqueio.** A contagem de 15 minutos ancora na primeira falha: na virada de uma janela para a outra cabem até 8 palpites em 15 minutos, contra os 5 do texto. A pausa de 15 minutos e o limite por IP continuam valendo.
- **Bloqueio como canal de e-mail e de negação de serviço** a uma conta (cada bloqueio manda um aviso à vítima, no máximo um a cada pausa): é o risco já aceito no STRIDE.
- **`atividade` best-effort** para a falha comum de login sob fila cheia (acima).
- **Último uso no `preParsing`.** A escrita do "último uso" parte da autenticação, não depois da resposta; é no máximo uma por minuto por sessão e só ocupa uma conexão do pool por alguns milissegundos.
- **O 401 de sessão expirada não limpa o cookie** no navegador (higiene, sem efeito de segurança).
- **503 antes de 423 sob saturação.** Com a fila de hash saturada, uma conta que já está em pausa recebe 503 em vez de 423 (a reserva da vaga vem antes do bloqueio, para o 503 sair sem custo). O cliente tenta de novo e recebe 423.
- **O cookie é reemitido antes de a escrita da renovação terminar.** Se a escrita falhar, o navegador fica com uma validade maior que a do banco; o banco é quem manda.

### Para a T014, T015 e T016

- **T014:** a matriz já tem login e logout com os cinco papéis; falta completar as 20 rotas e o teste "papel certo, sem CSRF" para elas.
- **T015 (feita em 02/12/2026; era bloqueante antes de qualquer merge):** a tabela `tentativa_desconhecida` só é limpa na limpeza periódica; o teto de 200 mil linhas e o alerta `tentativas_desconhecidas_acima_do_limite` também são dela.
- **T016:** o 503 com 50 logins simultâneos, medido com 1, 2 e todas as CPUs (a meta é menos de 100 ms), com `concorrenciaDeHash` calculada para essas CPUs; a contagem de linhas de `tentativa_desconhecida` depois de uma rajada de 503 (deve ser zero novas); o `EXPLAIN` da autenticação com carga concorrente; e o p95 de uma rota pública enquanto o login satura os hashes, com `UV_THREADPOOL_SIZE` 4 contra 8.

## Aceitar convite, "esqueci a senha" e redefinir senha (T010)

`api/src/modules/auth/credenciais.ts` (serviço) e as rotas em `rotas.ts`: `POST /api/admin/aceitar-convite`, `POST /api/admin/esqueci-senha` e `POST /api/admin/redefinir-senha`. Todas públicas de escrita (só `Origin`), só JSON, corpo de até 10 KB, entrada estrita e limite por IP (`LIMITE_ACESSO_POR_IP`, por /64 no IPv6). O link de 256 bits já é o identificador, então aceitar e redefinir não contam tentativas por pessoa.

**Aceitar e redefinir, na ordem que protege o link e o servidor (CA5.9):**

1. O formato do link e uma consulta **barata** dizem se ele vale. Link inexistente, vencido, já usado, de outro tipo, de pessoa desativada ou excluída, ou fora do formato: sempre `400 link_invalido`, **a mesma resposta**, sem calcular hash (CA2.5, CA2.9).
2. As regras da senha são conferidas **antes** de gastar o link: senha fraca é `400 validacao` no campo `senha` e o link continua valendo (CA2.1). O Zod já recusa token de mais de 64 caracteres e senha de mais de 128, antes de qualquer trabalho caro.
3. A vaga na fila de hash é reservada e o hash é calculado **fora de qualquer transação**. Fila cheia: 503 e o link não é gasto.
4. Uma transação curta **trava a pessoa** (`FOR NO KEY UPDATE`, na ordem de travas do plano), consome o link de forma atômica e grava a senha, a situação, as sessões e a atividade. Se a pessoa foi desativada no meio do caminho, o link já não vale e **nenhuma sessão nasce**; reativar não a ressuscita (CA4.11). Duas abas ao mesmo tempo: só uma tem sucesso (CA4.2).

**O que cada uma faz no sucesso:**

- **Aceitar convite:** a pessoa fica ativa com a senha nova, a sessão do cookie antigo (se havia) é apagada, nasce uma sessão nova e ela já entra (`convite_aceito` em `atividade`). "Manter conectado" vale como no login.
- **Redefinir senha:** além disso, **todas as sessões são encerradas**, os outros links de redefinição e a troca de e-mail pendente morrem (CA1.6b), a contagem de erros e o bloqueio são zerados (a redefinição funciona com a conta bloqueada, CA1.11b) e o aviso "sua senha foi alterada" sai **depois** da resposta, pela fila (`senha_redefinida` em `atividade`). Falha de e-mail não muda a resposta.

**"Esqueci a senha"** responde **202 sempre**, com o mesmo corpo para e-mail que existe e que não existe, **antes de qualquer consulta ao banco ou envio** (CA7.2): a rota só agenda o trabalho na fila (faixa `esqueci`, no máximo 20 esperando) e volta. O trabalho: acha a pessoa (só conta ativa; conta bloqueada também, porque redefinir é o caminho de volta), e, **sob a trava da pessoa**, conta os pedidos da última hora e emite o link. No máximo **3 pedidos por hora** por e-mail (CA5.2); dez pedidos ao mesmo tempo geram um único link vivo e no máximo 3 e-mails. O e-mail sai por outra fila (envio); se o serviço de e-mail estiver fora, a resposta é a mesma e só o log de segurança registra `email_falhou`, sem o endereço (CA6.2). Convite pendente, desativada ou inexistente: nada é enviado e nada diferente é respondido.

**Log de segurança:** `link_invalido`, `convite_aceito`, `senha_redefinida`, `esqueci_limite_por_hora`, `esqueci_descartado` e `esqueci_falhou`, só com IP, requisição, pessoa e o identificador (HMAC) do e-mail. Nunca o e-mail, o link nem o token.

## Usuários (T011)

`api/src/modules/usuarios/` (`servico.ts`, `usuarios.repositorio.ts`, `rotas.ts`, `validacao.ts`). Oito rotas sob `/api/admin/usuarios`, **só do Administrador** (o Editor recebe 403 `sem_permissao` em todas, mesmo com sessão, Origin e token certos), só JSON, corpo de até 10 KB, entrada estrita, `{id}` sempre um identificador válido (400 se não for) e saída com lista fechada de campos: `id`, `nome`, `email`, `papel`, `situacao`, `ultimoAcesso` e `criadoEm`. Nunca hash de senha, contagem de erros, pausa nem quem convidou. A situação mostrada é **derivada**: convite pendente, convite expirado, ativo, bloqueado ou desativado.

| Rota | O que faz |
|---|---|
| `GET /usuarios?pagina=&situacao=` | 25 por página, com o total (`count(*) OVER()`); filtro por situação; sem excluídos; página de 1 a 1000 e situação de uma lista fechada (senão 400) |
| `POST /usuarios` | convida (nome, e-mail em ASCII, papel); 201 com o usuário e o `convite` (`emailEnviado` e o `link`, só nesta resposta) |
| `PUT /usuarios/{id}` | muda nome e/ou papel; vale na próxima requisição da pessoa |
| `DELETE /usuarios/{id}` | exclui, com `confirmacao` igual a `EXCLUIR` (o servidor também confere) |
| `POST /usuarios/{id}/reenviar-convite` | link novo; o anterior deixa de valer |
| `POST /usuarios/{id}/desativar` e `/reativar` | desativa (sessões e links caem na hora) / reativa (apaga as sessões) |
| `POST /usuarios/{id}/desbloquear` | zera o bloqueio; com `enviarLinkDeSenha`, manda o link de redefinição **por e-mail** (nunca na resposta) |

**Regras de entrada (CA2.2 a CA2.4):** o nome tem de 1 a 120 caracteres, numa linha só, sem caractere de controle nem de formato do Unicode (inversão de direção, largura zero), sem `://` nem `www.`. O e-mail é só ASCII, de até 254 caracteres, guardado em minúsculas e sem espaços nas pontas. As mensagens de validação não repetem o valor enviado. E-mail repetido, inclusive de desativado, é 409 `conflito` com o erro no campo `email`; dois convites ao mesmo tempo para o mesmo e-mail dão um 201 e um 409.

**As proteções valem também com pedidos ao mesmo tempo (CA4.1, CA4.9):** tudo que muda o conjunto de Administradores (desativar, excluir, rebaixar) pede **primeiro** uma trava de transação dos administradores (`pg_advisory_xact_lock`), depois a linha da pessoa, depois token e sessão (a mesma ordem de aceitar e redefinir). Dois pedidos se enfileiram e o segundo vê o resultado do primeiro: nunca sobra o sistema sem Administrador ativo, e um dos dois é recusado (409 `acao_nao_permitida`). Ninguém desativa, exclui ou rebaixa a si mesmo (pode mudar o próprio nome), e quem age tem de ser um Administrador ativo no momento (conferido sob a trava). Seis desativações ao mesmo tempo terminam sem 503, mesmo com só 5 conexões, porque a espera pela trava é curta (`lock_timeout` de 3 s no pool de administração).

**Estados (decisão do plano):** só se desativa quem está ativo e só se reativa quem está desativado; para desfazer um convite errado, exclui-se. Quem já tem senha não recebe convite (409). Excluído responde **404 em tudo**, como se nunca tivesse existido.

**Convite e e-mail (CA1.7, CA1.8, CA6.1):** o link (com `#token=`, que não vai para servidor, log nem `Referer`) vai na resposta **só uma vez**, e a exibição fica em `atividade` como `convite_link_exibido`, sem o link, o nome nem o e-mail. O e-mail do convite é enviado **depois** de gravar, fora de transação, e aguardado com o tempo limite do adaptador: se o serviço de e-mail estiver fora, o usuário nasce com convite pendente e a resposta avisa `emailEnviado: false`, trazendo o link para copiar. O **teto de e-mails por hora** (`LIMITE_EMAILS_POR_HORA`) conta as linhas de `atividade` de quem convida (convites e reenvios, mais as trocas de e-mail da T012 e os links de senha do desbloqueio, CA5.11) sob uma trava por pessoa, então vale mesmo com pedidos ao mesmo tempo e sobrevive a reinícios; passou do teto, 429 e nenhum e-mail sai.

**Excluir (LGPD, CA1.12, CA1.12b):** apaga os links (inclusive o e-mail novo de uma troca pendente) e as sessões, e zera nome, e-mail e hash da senha; o `id` fica e o histórico (`atividade`, que nunca leva nome nem e-mail) segue apontando para ele. Uma varredura de `usuario`, `token`, `sessao` e `atividade` não acha mais nenhum dado da pessoa, e o e-mail liberado pode ser convidado de novo.

**Registro:** `convite_enviado`, `convite_reenviado`, `convite_link_exibido`, `usuario_editado`, `usuario_desativado`, `usuario_reativado`, `usuario_desbloqueado` (e `link_de_senha_enviado`, quando o link vai por e-mail) e `usuario_excluido`, com quem fez, quando, o alvo e o IP, na mesma transação da ação.

## Minha conta (T012)

`api/src/modules/minha-conta/` (`servico.ts`, `minha-conta.repositorio.ts`, `rotas.ts`). Qualquer papel logado entra (o Editor também). Rotas sob `/api/admin`, só JSON, corpo de até 10 KB, entrada estrita (**`papel`, `situacao` e `email` direto são recusados com 400**, CA2.8) e saída com lista fechada de campos.

| Rota | O que faz |
|---|---|
| `GET /minha-conta` | a pessoa, o token CSRF da sessão (derivado: pode ser pedido a qualquer momento) e o `emailPendente`, enquanto a troca não foi confirmada |
| `PUT /minha-conta` | `nome` (vale na hora) e/ou `emailNovo` com `senhaAtual` |
| `PUT /minha-conta/senha` | `senhaAtual` e `senhaNova`; 204 |
| `GET /minha-conta/sessoes` | aparelhos: só as próprias sessões, com navegador, sistema, último uso e `atual` |
| `DELETE /minha-conta/sessoes/{id}` | desconecta uma (a de outra pessoa dá 404, CA3.7); se for a atual, o cookie é limpo |
| `DELETE /minha-conta/sessoes` | "sair de todos os outros": mantém só a atual |
| `POST /confirmar-troca-email` | **pública** (só `Origin`): o link vem do e-mail novo, sem sessão; 204, e o cookie do navegador só é apagado se era de uma sessão da pessoa |

**A senha atual (CA3.11, CA5.10).** Pedida para trocar a senha e para trocar o e-mail, passa pela fila de hash e conta nas **mesmas tentativas do login**: a tentativa é reservada antes do hash, errar é **403** `senha_atual_incorreta` (nunca 401, para a tela não mostrar "Você foi desconectado"), e no limite a conta bloqueia: a sexta tentativa, até com a senha certa, é **423** sem calcular hash, e o bloqueio gera a linha de auditoria e o aviso por e-mail, como no login. Um 503 da fila devolve a tentativa. Acertar zera a contagem. Trocar o e-mail **sem** `senhaAtual` é 400 no campo `senhaAtual`.

**Trocar a senha (CA1.13).** As regras da senha nova são conferidas antes de qualquer hash (400 no campo `senhaNova`, sem gastar tentativa). Depois vêm **dois hashes, um depois do outro** (conferir a atual, gerar a nova), nunca aninhados e nunca dentro de transação. Uma transação curta trava a pessoa, grava a senha, mata os links de redefinição e a troca de e-mail pendentes e encerra as **outras** sessões; a atual continua, e o cookie da resposta nunca é o de apagar. O aviso "sua senha foi alterada" sai depois da resposta.

**Trocar o e-mail (CA1.13b a CA1.13d, CA4.7).** Nada muda até a confirmação no endereço **novo**: o pedido grava um link (um só pendente por pessoa; pedir de novo invalida o anterior), manda o link de confirmação ao endereço novo e um aviso ao endereço **antigo** (com o novo mascarado). Se o e-mail já é de outra pessoa, inclusive convidada ou desativada, é 409 no campo `emailNovo`; se é o da própria pessoa, também (409 "Este já é o seu e-mail.", antes do hash: decisão D36, em aberto com a proposta de manter). Conta no teto de e-mails por hora (429, nenhum e-mail sai): uma contagem barata vem antes do hash (quem já está no teto não gasta hash nem tentativa) e a conferência exata, na transação, sob a trava de envios. **Confirmar:** uma consulta barata valida o link, e uma transação trava a pessoa, consome o link, troca o e-mail, invalida os outros links e **derruba todas as sessões** (a confirmação vem do e-mail, sem sessão própria), e o endereço antigo recebe o aviso da troca. A unicidade vale na confirmação: se alguém recebeu esse e-mail em convite no meio do caminho, é 409 `conflito` e **nada é gasto**; como o corpo desta rota só tem o link, o erro não aponta campo e diz o motivo na mensagem ("Este e-mail já está em uso."). O cookie do navegador onde se confirma só é apagado se era de uma sessão da pessoa (que caiu junto com as outras): confirmar num navegador com a sessão de outra pessoa não a desconecta. Link usado, vencido, inexistente, de outro tipo ou fora do formato: 400 `link_invalido`, sempre igual.

**Registro:** `nome_alterado`, `senha_alterada`, `troca_email_pedida` e `troca_email_confirmada`, sem nome, e-mail nem link.

## Comandos de instalação (T013)

`api/src/cli/` (`criar-admin.ts`, `recuperar-admin.ts`, `comum.ts`, `argumentos.ts`) e a lógica em `api/src/modules/instalacao/servico.ts`. Não são rotas: rodam no servidor, na instalação ou quando alguém perde o acesso.

```
npm run criar-admin -w api -- --nome "Fulano de Tal" --email fulano@exemplo.com
npm run recuperar-admin -w api -- --email fulano@exemplo.com
```

Na VPS, com a API já compilada, usam-se `criar-admin:prod` e `recuperar-admin:prod` (rodam `dist/cli/…`). Os dois leem o `api/.env` como a própria API.

**`criar-admin` (CA1.1, D26):** cria o primeiro Administrador **com convite pendente** e manda o e-mail de convite. O nome e o e-mail vêm **só dos argumentos**, na hora: ficam fora do repositório (que é público) e de variável de ambiente. **A saída nunca mostra o link nem uma senha** (só "Convite enviado para m\*\*\*@dominio…"): a credencial não passa pelo desenvolvedor. Se o e-mail não sair, o comando **falha** (código 1), sem mostrar o link, a conta fica pendente e **rodá-lo de novo, com os mesmos dados, reenvia o convite** (um link novo; o anterior deixa de valer). Recusa: se já existe um Administrador ativo; se existe convite pendente de Administrador para **outro** e-mail; se o e-mail já pertence a outra conta; nome ou e-mail inválidos (as mesmas regras do convite, e-mail só em ASCII). Duas execuções ao mesmo tempo se enfileiram pela trava dos administradores.

**`recuperar-admin` (CA1.16, D32):** manda um **link de redefinição de senha** (nunca uma senha) a um Administrador **ativo** (inclusive com a conta bloqueada: usar o link zera o bloqueio). Recusa quem não é Administrador ativo (Editor, desativado, convite pendente, inexistente). Pedir de novo invalida o link anterior. **Se o e-mail cadastrado foi perdido**, não há comando: a saída é a intervenção direta no banco, por quem tem acesso a ele (trocar o `email` do usuário por um endereço que a pessoa controle e rodar este comando).

**Registro (CA7.7):** `criar_admin_cli` e `recuperar_admin_cli` em `atividade`, com `usuario_id` **nulo** (é um comando de instalação), o alvo e nada de nome, e-mail nem link.

**Saída segura:** código 0 deu certo, 2 argumentos errados, 1 qualquer outra falha. Um erro inesperado mostra só o **nome** do erro (a mensagem pode trazer o endereço do banco ou um e-mail); configuração inválida mostra só o nome da variável. Um teste roda os comandos como processo, contra um falso Mailpit, e confere que a saída nunca traz link, token, endereço do banco nem o e-mail inteiro.

## Correções do review-gate do bloco C

Os quatro revisores olharam T010 a T013 em 30/11/2026. Backend e performance aprovaram; segurança e qualidade reprovaram, com um Alto cada. Tudo o que era Alto ou Médio foi corrigido, com teste antes (ou, onde o código já estava certo e faltava a prova, com o teste visto vermelho por uma mutação temporária).

**Troca de e-mail × troca de senha (Alto, segurança).** Quem tem a senha da vítima pode pedir a troca do e-mail para um endereço dele. A vítima recebe o aviso e faz o que ele manda: troca a senha. Antes, isso não matava o link de confirmação, e o atacante confirmava a troca depois e ficava com a conta. Agora **redefinir e trocar a senha invalidam também a troca de e-mail pendente** (RN15, CA1.6b e CA1.13 atualizados na spec).

**CA4.3 sem teste (Alto, qualidade).** O critério tinha passado de tarefa em tarefa sem ganhar teste. Agora vinte rodadas de "reenviar o convite e aceitar o link antigo ao mesmo tempo" só aceitam dois estados finais: o aceite venceu (conta ativa, uma sessão, nenhum convite vivo, reenvio recusado) ou o reenvio venceu (link antigo morto, um convite vivo, nenhuma sessão). Na prática o reenvio vence quase sempre, porque o aceite calcula o hash antes de travar; forçar a outra ordem com uma barreira ficou para a T014.

**Prazo da transação (Médio, performance).** Desativar, excluir, rebaixar, reenviar, desbloquear com link e pedir troca de e-mail esperam duas travas em série, cada uma até o `lock_timeout` de 3 s, e o prazo padrão do Prisma (5 s) encerrava a transação com P2028, que virava 500. O prazo da transação passou a **8 s** e o **P2028 vira 503** (inclusive "não conseguiu começar", com o pool cheio). O prazo é conferido entre comandos, não corta o que está rodando: no pior caso a conexão fica presa ~8 s + 5 s do `statement_timeout`. Medido pelo revisor: transação de 9 s dá P2028 em 9,1 s e 503; com o pool cheio, os pedidos novos recebem 503 em ~2 s e nenhuma conexão vaza.

**Outros:**

- Editar quem tem convite válido mostra `convite_pendente` (mostrava sempre `convite_expirado`).
- O pedido de troca de e-mail **trava a pessoa** depois da trava de envios e recusa quem foi desativado enquanto a senha atual era conferida; com nome e e-mail juntos, grava também `nome_alterado`.
- **Desbloquear com link de senha conta no teto de e-mails por hora**: a ação grava `link_de_senha_enviado`, que entra na contagem (CA5.11 atualizado).
- `EMAIL_PROVEDOR=resend` sem `RESEND_API_KEY` falha, em vez de mandar o e-mail de produção ao Mailpit; a escolha do adaptador tem teste.
- O serviço de instalação lê o banco por `instalacao.repositorio.ts`; rodar `criar-admin` de novo com outro nome corrige o nome da conta pendente.
- Testes: o 503 da fila de hash em Minha conta devolve a tentativa; os testes de rota usam relógio parado e contador em vez de `Date.now` e `Math.random`; nada de `expect` dentro de `if`.

**2ª rodada (30/11/2026): os quatro APROVARAM.** Backend (Médio) e segurança (Baixo) acharam a mesma corrida: se a dona troca ou redefine a senha enquanto o pedido de quem tem a senha roubada ainda calcula o hash, a transação dele seguia e emitia um link de troca de e-mail novo, ou gravava uma senha que ele conhece. Corrigido: **sob a trava da pessoa, trocar a senha e pedir troca de e-mail exigem que a sessão de quem pediu ainda exista** (os dois caminhos de troca de senha a apagam); senão, 401 `sessao_expirada` (CA3.11b, novo na spec).

O que ficou para depois está distribuído no `tasks.md` (T014, T016 e T017).

## Matriz e varreduras (T014)

**O quê.** O fechamento da segurança da fase, quase todo em testes de integração novos em `api/tests/integration/acesso/`, contra o PostgreSQL real e pelo HTTP, com a API montada inteira por `tests/apoio/app-de-acesso.ts` (login de verdade, relógio parado, e-mail e log em memória, hashes contados):

- **Matriz de autorização com sessões reais** (`matriz-de-autorizacao.test.ts`, CA3.10): as 20 rotas da fase (e as duas de saúde) × anônimo, editor, administrador, desativado e sessão expirada, conferindo o status **e** o código de erro de cada célula. O desativado é um Administrador que entrou e foi desativado, e a sessão expirada entrou 9 horas antes: as duas sessões **existem no banco**, e mesmo assim dão 401 `sessao_expirada`. À parte, cada rota de escrita com o papel certo e sem o token CSRF (ou sem a `Origin`) dá 403 `csrf_invalido`. A matriz unitária (`tests/unit/app/`) continua, com o autenticador falso, para pegar rota nova.
- **Varreduras** (`varreduras.test.ts`, CA7.6, CA7.8, CA7.9): um roteiro passa pelas 20 rotas com sucesso e com erro (senha errada, link usado, e-mail repetido, corpo grande, JSON quebrado, e-mail fora do ar com uma mensagem que repete o endereço e o link). Nenhuma resposta traz hash (de senha, de link ou de sessão), token de sessão, link de senha ou de e-mail, nem campo interno; o link de convite só aparece nas duas respostas que o mostram ao Administrador; todo usuário tem exatamente os sete campos; toda resposta sai com `no-store`. O log inteiro (aplicação e segurança) não traz senha, link, token, cookie, token CSRF nem e-mail.
- **Entrada e limites** (`entrada-e-limites.test.ts`, CA2.8, CA5.3, CA5.4): o limite por IP dá 429 **antes do hash** nas sete rotas que calculam hash ou consomem link; nas 17 rotas com corpo, campo desconhecido, `__proto__` e `constructor` dão 400 sem repetir o valor, corpo acima de 10 KB dá 413, e nome, e-mail e senha acima de 120, 254 e 128 caracteres dão 400 no campo, nada disso com hash.
- **Atividade** (`atividade.test.ts`, CA7.7): cada ação grava a linha certa, com quem, quando, o quê, sobre quem e o IP, sem nome, e-mail, senha, token nem link; e-mail desconhecido no login não grava nada.
- **Pedidos do review-gate C:** número de consultas fixado (`consultas.test.ts`: `GET /usuarios` e `GET /minha-conta/sessoes` fazem a autenticação e 1; `GET /minha-conta`, a autenticação e 2, que a T016 baixou para 1); pelo HTTP (`pelo-http.test.ts`), o Editor promovido entra em Usuários com a mesma sessão (CA1.9), o aceite e a redefinição não reaproveitam o cookie do navegador (CA7.5) e o bloqueio por Minha conta manda o aviso (CA5.10); o CA4.3 ganhou a ordem forçada em que o aceite vence (uma transação do teste segura a linha da pessoa, o aceite e depois o reenvio esperam na trava, conferidos no `pg_stat_activity`, sem `sleep`); o esqueleto dos comandos (`executarComando`) tem teste unitário dos códigos de saída.

**Mudanças de código.**

- **Limite por IP em Minha conta (RN22 e CA5.3, mudança aprovada em 02/12/2026).** `PUT /minha-conta/senha` e `PUT /minha-conta` **com `emailNovo`** passam a usar o mesmo limite das rotas de acesso (`LIMITE_ACESSO_POR_IP`, 20 por 15 minutos), antes do hash: com a senha atual certa, uma pessoa sozinha ocupava o teto global de hashes. Trocar só o nome não conta nem é barrado: em `PUT /minha-conta` o limite roda no `preHandler`, com o corpo já validado, e só vale para o pedido com `emailNovo`. Nessa rota o `LIMITE_IGNORAR_IPS` (só da medição de performance) não se aplica.
- **Tipo do P2028 no log.** O P2028 continua 503 para o cliente, mas o log da aplicação diz o tipo: `nao_comecou` e `prazo_vencido` (passageiros, `warn`) ou `transacao_fechada` (usar a transação depois do fim, defeito de programação, `error`). O tipo vem da mensagem do Prisma 7.10.1, lida só em `traduzirErroDoBanco`; só o código e o tipo vão ao log. Um teste de integração confere os três com erros reais.
- **Cobertura por parte.** O `vitest.config.ts` confere 90% (linhas, ramos, funções e instruções) em **cada** módulo de `src/modules/`, em `src/plugins/` e em `src/shared/`, além do global: antes, um módulo abaixo de 90% se escondia atrás dos outros (instalação estava em 81% de ramos e Minha conta em 87%). Os ramos que faltavam ganharam teste (fila de hash sem vaga, pessoa desativada durante os hashes, a corrida do e-mail no `criar-admin`, banco fora do ar). `src/cli/` entrou na cobertura, menos os dois arquivos de entrada (`criar-admin.ts` e `recuperar-admin.ts`), que só ligam as peças e rodam como processo nos testes de integração.

**Por quê.** A matriz unitária usava um autenticador falso, e o desativado e a sessão expirada eram só cookies inventados: não provavam que a sessão de uma pessoa desativada, ainda no banco, deixa de valer. As varreduras percorrem tudo de uma vez, para que uma rota nova ou um log novo que vaze apareça mesmo que ninguém lembre de testar aquele caso.

## Limpeza periódica (T015)

**O quê.** `api/src/modules/limpeza/`: `limpar()` apaga o que venceu e `conferirTeto()` cuida de `tentativa_desconhecida` quando passa de 200 mil linhas (CA5.7).

| Tabela | Sai quando | Fica |
|---|---|---|
| `tentativa_desconhecida` | passou da janela do bloqueio **e** não há pausa em vigor | bloqueada ou dentro da janela |
| `sessao` | `expira_em` já passou | a que ainda vale |
| `token` | `expira_em` já passou **e** foi criado há 1 h ou mais | o da última hora (ainda conta no limite de pedidos, CA5.2) e o invalidado que não venceu |
| `atividade` | mais de 12 meses (RN25, D22) | a de exatos 12 meses |

**Como.** Lotes de 5.000 pela chave primária, pausa de 100 ms entre eles, fim no lote que apaga menos de 5.000 e prazo total de 60 s (o que sobra fica para a próxima). Os contadores vão primeiro, porque são a tabela que quem ataca faz crescer. O teto usa a estimativa do catálogo (`pg_class.reltuples`, a do último ANALYZE ou VACUUM), nunca `count(*)`: acima dele, alerta `tentativas_desconhecidas_acima_do_limite` e apaga já as vencidas, sem nunca deixar de criar linha (CA7.3).

- **Gatilho:** o `servidor.ts` o liga depois de abrir a porta; roda de hora em hora, com `unref` (a primeira vez, uma hora depois de subir). Uma limpeza por vez: a que chega espera a anterior.
- **Teto:** o login conta a primeira falha de cada e-mail desconhecido e, na milésima, confere o teto sem esperar; a resposta é a mesma. O 503 da porta não conta nem deixa linha.
- **Falha (D35):** cada tabela é independente. O rastro é o evento de alerta `limpeza_falhou` no log de segurança, sem a mensagem do erro; não há nova tentativa antes da hora seguinte (ou, no teto, de mais 1.000 tentativas) e a API nunca cai por isso.
- **Desligamento:** no `onClose` único, a limpeza para ao mesmo tempo que as filas esvaziam: o lote em andamento termina, nenhum outro começa e só então o banco fecha.

**Por quê.** O lote usa `FOR UPDATE SKIP LOCKED`: a linha que outra transação está usando fica para a próxima, então a limpeza não espera trava e não apaga um contador que acabou de ser renovado (a forma direta do plano apagava; visto por mutação). Medido em 02/12/2026 na máquina de desenvolvimento, com 100 mil linhas vencidas por tabela, os lotes medidos (os de tentativas e parte dos de sessões) ficaram entre 12 e 19 ms; o teste exige menos de 1 s em cada um.

## Performance (T016)

**O quê.** As metas da spec (§5) medidas com carga real e o medidor que a Fase 0 tinha adiado (`api/tests/perf/`, `npm run test:perf -w api`), mais cinco ajustes de código pedidos no review-gate C. Os números, as ressalvas e o que ficou para a VPS estão em [`docs/perf/2026-12-04-acesso.md`](../perf/2026-12-04-acesso.md); os planos das consultas, em [`docs/perf/2026-12-04-acesso-explain.md`](../perf/2026-12-04-acesso-explain.md).

**Como se mede.** A API compilada roda num processo filho com 1, 2 ou todas as CPUs fixadas (afinidade do Windows); a carga sai de outro processo, com sockets reais, e o atraso do laço, o tempo de cada hash e o uso de CPU são medidos de dentro da API. Cada medição sobe o próprio PostgreSQL pelo Testcontainers (imagem e configurações do `docker-compose.yml`, gravação em disco ligada) e conta as consultas com `pg_stat_statements`; os planos vêm do `auto_explain`, com o SQL exato que a API manda. Nada toca no banco de desenvolvimento. Método completo em [`docs/perf/README.md`](../perf/README.md).

**O que saiu (Windows, máquina livre, 3 rodadas).** A autenticação faz 1 consulta (~0,03 ms no banco) e soma 6 a 12 ms ao p95; a lista de usuários fica em 15 a 30 ms de p95; 5 logins simultâneos ficam em 555 a 753 ms de p95, com o laço abaixo de 33 ms; numa rajada de 50 logins, os que não cabem recebem 503 em 13 a 37 ms (p95), sem nenhum comando no banco nem linha nova de e-mail desconhecido; a rota pública segue abaixo de 40 ms de p95 com 50 logins por segundo. Cada lote da limpeza, com 100 mil linhas vencidas por tabela, fica abaixo de 35 ms.

**O que não cabe na meta.** Com outro programa disputando a CPU, uma rodada de login passou de 800 ms e o 503 da rajada de 100 ms. Em fluxo contínuo, quem consegue lugar na fila de 8 e espera mais de 2 s recebe o 503 com ~2 s (é o prazo da fila do plano, e não o 503 da porta). A meta vale na VPS, que ainda não existe: lá ficam pendentes o 503 em rajada e em fluxo, `availableParallelism` contra `cpus` no container e a concorrência de hash com 2 vCPUs (aqui, com 2 CPUs, 2 hashes por vez dão 60 a 95% mais logins por segundo, mas a fórmula do plano dá 1).

**Mudanças de código (sem mudar resposta).**

- Todo `update` em `usuario` pede só o `id` de volta (`select`): antes o Prisma devolvia a linha inteira, inclusive o hash da senha.
- `GET /minha-conta` lê a pessoa e a troca de e-mail pendente numa consulta (autenticação + 1, eram 2) e não lê mais o hash da senha.
- Aceitar convite e redefinir a senha leem o link e a pessoa numa consulta antes do hash (eram 2; `buscarPorId` saiu).
- Desconectar um aparelho e sair de todos os outros mandam o `DELETE` direto, sem transação interativa em volta (eram `BEGIN`, `DELETE` e `COMMIT`).
- O teste do prazo da transação confere o invariante (prazo ≥ 2 × `lock_timeout` + 1 s, com o `lock_timeout` lido do banco) sem os 5,6 s de `pg_sleep`; `banco.ts` exporta os dois prazos.

**Por quê nada mais mudou.** Nenhuma meta falhou com a máquina livre e todos os planos ficam abaixo de 1 ms (o `contarEnviosDe`, ~1 a 3 ms com 505 mil atividades). Por isso não entrou índice em `expira_em`, índice parcial de links pendentes, `fillfactor` (85% das renovações de sessão e 98% das escritas em `usuario` já são HOT) nem mudança no pool de threads (4 e 8 fios empatam).

## Fechamento (T017)

**O quê.** Os Baixos de código que os review-gates do bloco C e a T016 deixaram, a documentação da fase (este documento, `api/README.md`, `api/CHANGELOG.md`, `api/.env.example`, a tabela de comandos do `api/CLAUDE.md`) e a decisão D36. O review-gate da fase inteira vem depois.

**Mudanças de comportamento (com teste visto vermelho antes):**

- `POST /confirmar-troca-email` só apaga o cookie do navegador se ele era de uma sessão da pessoa que confirmou (antes apagava sempre, mesmo o de outra pessoa ou sem cookie). A conferência é uma contagem pelo índice único de `sessao(token_hash)`, na mesma transação, antes de derrubar as sessões.
- O 409 dessa confirmação não aponta mais o campo `emailNovo`, que não existe no corpo dela; `ErroDeConflito` passou a aceitar a mensagem.
- O pedido de troca de e-mail confere o teto de e-mails por hora **antes** do hash da senha atual: quem já está no teto recebe 429 sem gastar hash nem tentativa (antes, com a senha errada, levava 403 e uma tentativa a mais).
- Criar um link (`token.create`) pede só o `id` de volta: o `RETURNING` não traz mais o hash do link nem o e-mail novo (o mesmo conserto da T016 para `usuario`).

**Refatorações (a suíte inteira verde antes e depois, sem mudar resposta):**

- `src/modules/auth/rotas-comuns.ts`: o limite do corpo, o limite por IP de 15 minutos, `autenticacaoDe` (quem faz a requisição), os parâmetros com `id`, o corpo vazio e o esquema e a saída da pessoa, que as rotas de acesso, de Minha conta e de usuários repetiam. A lista de usuários estende o esquema da pessoa ativa com a situação derivada.
- `src/shared/tempo.ts`: `MINUTO_MS`, `HORA_MS` e `DIA_MS`, antes declarados em seis módulos.
- A situação derivada (convite pendente ou expirado, ativo, bloqueado, desativado) é um fragmento de SQL só (`situacaoDerivada`), usado na página da lista e na contagem; o convite vigente também (`conviteVigenteDe`).
- `SITUACOES_DA_LISTA` é `as const satisfies`, e as rotas de usuários não têm mais `as`.
- Minha conta não recebe mais `email`, `ligacoes` nem as filas (todo e-mail dela sai pelos avisos); as ligações da administração são montadas uma vez em `montarServicosDeAcesso`.
- A instalação não importa mais o repositório de Minha conta: `emailEmUso` foi para o repositório de usuários, e `gravarNome` saiu (era o `atualizarNomeEPapel` só com o nome).
- As três checagens de "o sistema precisa de pelo menos um Administrador ativo" ficaram numa função, com o comentário de defesa em profundidade: pela API elas não disparam, porque quem age já é um Administrador ativo, conferido sob a mesma trava, e nunca age sobre si mesmo.
- Nomes de teste citam a regra que provam, não a rodada de revisão.

**Por quê.** Nenhum desses itens era falha explorável (todos Baixos); juntos, deixam cada regra num lugar só antes de a Fase 3 trazer mais rotas e mais escritas, e a documentação fiel ao que o código faz.

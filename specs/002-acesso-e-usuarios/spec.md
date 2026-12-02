# Spec 002: Acesso e usuários (Fase 1 da API do catálogo)

- **Status:** Aprovada em 24/11/2026 (os revisores de segurança e de performance aprovaram na 2ª rodada, sem Crítico nem Alto)
- **Criada em:** 2026-11-24 · **Revisada em:** 2026-11-24 (1ª rodada: segurança reprovou com 3 Altos e 13 Médios, performance com 1 Alto e 6 Médios; tudo incorporado abaixo)
- **Fonte:** `docs/especificacao.md` (seções "Administração, login e usuários", "Modelo de dados e API" e "Requisitos não funcionais") e `PROMPT_BACKEND_FALCAO.md` (seções 6, 7.1 e 11, Fase 1)
- **Depende de:** spec 000 (fundação), já concluída na branch `feat/api-fundacao`

> O **quê** e o **porquê**. O como fica no [plan.md](./plan.md).

## 1. Objetivo

Dar à administração do catálogo uma porta de entrada segura: só entra quem foi convidado, cada pessoa tem o papel certo, e tudo o que acontece com contas e acessos fica registrado.

Entregam-se, só na API (a tela é do front, depois):
- o primeiro Administrador, criado por um comando na instalação, e um comando de recuperação para o caso de ninguém conseguir entrar;
- convite, aceite do convite, login, logout, "esqueci a senha" e redefinição;
- sessões, com lista de aparelhos e encerramento imediato;
- bloqueio por tentativas erradas;
- gestão de usuários por quem é Administrador, com as proteções contra ficar sem administrador;
- "Minha conta": nome, senha e troca de e-mail com confirmação;
- proteção contra CSRF e limites de tentativas, de envios de e-mail e de trabalho caro (hash de senha);
- o registro das ações de acesso (`atividade`) e um log de segurança separado.

A Fase 0 já recusa (401) toda rota que não seja pública. Esta fase troca essa recusa pela conferência real da sessão e do papel (spec 000, RN5), e é a primeira com dado pessoal: por isso a segurança pesa mais que em qualquer outra parte.

## 2. Regras de negócio

| # | Regra | Fonte |
|---|---|---|
| RN1 | Não existe cadastro aberto: toda conta nasce de um convite. | especificação, "Administração, login e usuários" |
| RN2 | O primeiro Administrador é criado por um comando na instalação (nome e e-mail), que envia o convite. Nenhuma senha passa pelo desenvolvedor, e o link nunca aparece na saída do comando (D26). | especificação, "Como o primeiro acesso acontece", 1; D26 |
| RN3 | Existem dois papéis, Administrador e Editor. A permissão é conferida **no servidor em toda chamada**; esconder menu é só aparência. Usuários, Configurações e Atividades são só do Administrador (Editor recebe 403). | especificação, "Papéis e permissões" |
| RN4 | Convite tem nome, e-mail e papel. O e-mail é único, sem diferenciar maiúsculas, **inclusive entre desativados**. O link vale 7 dias e é de uso único. "Reenviar convite" invalida o anterior. O Administrador pode copiar o link para mandar por WhatsApp; **essa exibição fica registrada** (RN25). | especificação, "Regras de usuários"; revisão de segurança |
| RN5 | Situações: convite pendente → ativo → (bloqueado) → desativado → excluído. Convite vencido aparece como "Convite expirado", com "Reenviar". "Bloqueado" é temporário e vem das tentativas erradas, não é uma situação gravada à parte. Quem está excluído não aparece na lista e qualquer ação sobre ele responde 404. | especificação, "Regras de usuários"; modelo `usuario` |
| RN6 | O Administrador muda nome e papel de outra pessoa. O e-mail só a própria pessoa muda, em Minha conta, **informando a senha atual**, com confirmação no e-mail novo. Ao **pedir** a troca e ao **confirmar**, o endereço antigo é avisado (D27). | especificação, "Regras de usuários"; D27; revisão de segurança |
| RN7 | Mudar o papel vale na **próxima requisição**, sem a pessoa precisar sair. | especificação, "Regras de usuários" |
| RN8 | Desativar corta o acesso na hora: encerra todas as sessões **e invalida todos os links pendentes** da pessoa (convite, redefinição, troca de e-mail). É reversível com "Reativar". Produtos e histórico ficam. | especificação, "Regras de usuários"; revisão de segurança |
| RN9 | Excluir exige digitar EXCLUIR e é irreversível: apaga nome, e-mail, senha, sessões e links; o histórico passa a mostrar "Usuário excluído"; o `id` fica. Nenhum registro guarda nome ou e-mail de quem foi excluído. | especificação, "Regras de usuários"; prompt 7.1 (LGPD) |
| RN10 | Ninguém desativa, exclui ou rebaixa a si mesmo, e sempre existe pelo menos 1 Administrador ativo, **também com dois pedidos ao mesmo tempo**. | especificação, "Regras de usuários"; critérios de aceite; prompt 7.1 |
| RN11 | Bloqueio: 5 senhas erradas seguidas em 15 min pausam a conta por 15 min. O Administrador desbloqueia antes, com ou sem envio de um link para criar senha nova (D23). **Redefinir a senha por link também desbloqueia**, para o único Administrador nunca ficar trancado do lado de fora. | especificação, "Regras de usuários"; D3, D23; revisão de segurança |
| RN12 | Login é e-mail + senha. O erro é sempre genérico ("E-mail ou senha incorretos"). "Conta desativada" só aparece **depois** de a senha estar correta. A ordem é: bloqueio, senha, situação. | especificação, "Regras de login e senha" |
| RN13 | Senha: mínimo 8 caracteres (configurável), com letras e números, diferente do e-mail e fora de uma lista de senhas comuns (sem diferenciar maiúsculas, com Unicode normalizado), no máximo 128 caracteres. Guardada com Argon2id. Pedir a senha atual para trocar a senha ou o e-mail: errar conta no bloqueio (RN11). | especificação, "Regras de login e senha"; D28; prompt 7.1 |
| RN14 | "Esqueci a senha" responde sempre "Se o e-mail existir, enviamos um link", **sem esperar nem o banco nem o e-mail**. O link vale 1 hora e é de uso único. No máximo 3 pedidos por hora por e-mail. Funciona também para conta bloqueada. | especificação, "Regras de login e senha"; revisão de segurança |
| RN15 | Ao redefinir a senha (ou trocá-la em Minha conta), encerram-se todas as outras sessões, **morrem os outros links de redefinição e a troca de e-mail pendente** e a pessoa entra (na redefinição, direto). A troca de e-mail morre porque o aviso ao endereço antigo manda trocar a senha: isso tem de impedir que quem pediu a troca a confirme. | especificação, "Regras de login e senha"; revisão de segurança (a troca de e-mail entrou no review-gate do bloco C, 30/11/2026) |
| RN16 | Sessão em cookie `HttpOnly`, `Secure`, `SameSite=Lax`. Expira com 8 h sem uso; "Manter conectado" dura 30 dias **sem uso** (renova a cada acesso). Todas têm **teto de 90 dias** desde o login (D21). | especificação, "Regras de login e senha"; D3, D21 |
| RN17 | Minha conta lista as sessões ativas (navegador, sistema, último uso) com "Desconectar" e "Sair de todos os outros". A cidade aproximada fica de fora (D13). | especificação, "Aparelhos"; D13 |
| RN18 | Sair encerra a sessão no servidor. | especificação, "Sair" |
| RN19 | E-mails enviados: convite, redefinição de senha, confirmação de troca de e-mail, aviso "sua senha foi alterada", aviso "sua conta foi bloqueada" e os dois avisos ao endereço antigo (ao pedir e ao confirmar a troca). Remetente `nao-responda@bahiafalcao.com.br`. São de **texto puro**; o nome da pessoa nunca vai no assunto. | especificação, "E-mails enviados"; R8; D27; revisão de segurança |
| RN20 | Minha conta: nome, e-mail (com a senha atual e confirmação), senha (pede a senha atual) e aparelhos. | especificação, "Papéis e permissões" e "Matriz de estados" |
| RN21 | Rotas de escrita **públicas** (login, logout, esqueci, redefinir, aceitar convite, confirmar troca) conferem o `Origin`. Rotas de escrita **autenticadas** conferem o `Origin` **e** o token anti-CSRF. | especificação, "Requisitos não funcionais"; prompt 7.1 |
| RN22 | Limite de tentativas: login e "esqueci a senha", por IP **e** por e-mail; aceitar convite, redefinir e confirmar troca, por IP (o link de 256 bits já é o identificador); trocar a senha e pedir troca de e-mail em Minha conta, por IP (aprovado em 02/12/2026: com a senha certa, uma pessoa só ocuparia o teto global de hashes; trocar só o nome fica livre). Há ainda um teto de envios de e-mail por hora por pessoa que dispara convite, reenvio, troca de e-mail ou link de senha ao desbloquear. | especificação, "Requisitos não funcionais"; prompt 7.1 |
| RN23 | Links de e-mail (convite, redefinição, troca de e-mail) são aleatórios (256 bits), guardados só como hash, de uso único e com validade (7 dias, 1 hora, 1 hora). Reenviar invalida o anterior. Só vale se a pessoa estiver no estado certo (convidado para o convite; ativa para redefinir e trocar e-mail). | especificação, modelo `token`; prompt 7.1; revisão de segurança |
| RN24 | Login e "esqueci a senha" respondem igual exista ou não o e-mail, **inclusive no tempo de resposta**, e os avisos por e-mail (bloqueio, senha alterada) saem sempre depois da resposta. | prompt 7.1 (anti-enumeração) |
| RN25 | Fica gravado em `atividade`: login (sucesso) e falha de login de conta que existe, bloqueio (uma linha por bloqueio, não uma por tentativa), aceite do convite, redefinição e troca de senha, troca de e-mail, ações sobre usuários, exibição do link de convite ao Administrador e as ações dos comandos de instalação, com quem, quando, o quê e o IP (D22). O `resumo` é estruturado e **nunca leva nome nem e-mail** (a tela monta o texto pelo `id`). Falha de login de e-mail desconhecido vai só para o log de segurança. Registros com mais de 12 meses são apagados. | especificação, modelo `atividade`; prompt 6 e 7.1; D22; revisão de segurança e de performance |
| RN26 | As respostas nunca trazem hash de senha, hash de token, token ou campo interno. | prompt 6 e 7.1 |
| RN27 | Há um **log de segurança separado** (login, falhas, bloqueios, CSRF recusado, falha de e-mail) e **nenhum log** guarda senha, link, token, cookie, token CSRF nem e-mail (no lugar do e-mail, um identificador derivado que não se desfaz). | prompt 6; revisão de segurança |
| RN28 | Trabalho caro tem teto: no máximo um número pequeno de hashes de senha ao mesmo tempo, com fila curta e prazo. Passou disso, a resposta é 503 imediata em vez de esperar. | revisão de performance |

## 3. Fora de escopo

- Tela de login, "Primeiro acesso", Usuários e Minha conta (front, depois).
- A **cidade aproximada** das sessões (D13): guarda-se navegador, sistema e IP.
- Tela e rotas de **Registro de atividades** (Fase 6). A limpeza dos 12 meses vem **já nesta fase**, porque o IP é dado pessoal e a tabela já recebe dados.
- **Configurações** (Fase 6), **categorias** (Fase 2) e **produtos** (Fases 3 e 4). A regra "Editor tem 403 em Configurações e Atividades" vale quando essas rotas existirem e entra na matriz de cada fase.
- `/docs` e o contrato OpenAPI (Fase 4). A regra "em produção, `/docs` exige login de Administrador" (D16) vem junto.
- **Verificação em duas etapas (2FA)**: não está na especificação e fica **fora desta fase**, como candidata da Fase 7, antes da produção (D30).
- Login social e "lembrar aparelho": não estão na especificação.
- A escolha final entre `bahiafalcao.com.br/api` e o subdomínio (D1, Fase 7). A Fase 1 funciona nas duas opções.
- Backup, deploy e o domínio do remetente no Resend (Fase 7); aqui o e-mail sai pelo Mailpit local.

## 4. Critérios de aceite

### Caminho feliz
- **CA1.1:** Dado um banco sem usuários, quando o desenvolvedor roda o comando de criar o primeiro Administrador com nome e e-mail, então nasce um usuário Administrador com convite pendente e o e-mail de convite sai. A saída do comando não mostra senha nem link. Se o e-mail não sair, o comando falha, ainda sem mostrar o link, e rodá-lo de novo reenvia o convite enquanto a conta estiver pendente (D26).
- **CA1.2:** Dado um convite válido, quando a pessoa define uma senha que cumpre as regras, então a conta fica ativa, o link deixa de funcionar e ela já entra, com a sessão aberta.
- **CA1.3:** Dado um usuário ativo, quando entra com e-mail e senha corretos, então recebe o cookie de sessão, o contador de erros zera e o último acesso é gravado.
- **CA1.4:** Dado o login com "Manter conectado", quando a sessão é criada, então ela vale 30 dias sem uso (a validade renova a cada acesso), com teto de 90 dias desde o login (D21). Sem "Manter conectado", vale 8 h sem uso, com o mesmo teto.
- **CA1.5:** Dado um usuário logado, quando sai, então a sessão é apagada no servidor e o mesmo cookie deixa de servir.
- **CA1.6:** Dado um e-mail cadastrado, quando a pessoa pede "esqueci a senha", então recebe o link; ao usá-lo com uma senha válida, as outras sessões são encerradas, ela entra direto e chega o aviso "sua senha foi alterada".
- **CA1.6b:** Dados dois links de redefinição vivos, quando a pessoa redefine (ou troca) a senha, então o outro link também deixa de funcionar. Dada uma troca de e-mail pendente, quando a pessoa redefine (ou troca) a senha, então o link de confirmação do e-mail novo também deixa de funcionar e o e-mail não muda.
- **CA1.7:** Dado um Administrador, quando convida nome, e-mail e papel, então o usuário nasce com convite pendente, o e-mail sai e a resposta traz o link para ele copiar (só nessa resposta: o servidor guarda apenas o hash). Fica registrado que o link foi exibido a ele.
- **CA1.8:** Dado um convite pendente ou vencido, quando o Administrador reenvia, então um link novo é criado e o anterior deixa de funcionar.
- **CA1.9:** Dado outro usuário, quando o Administrador muda o nome ou o papel, então a mudança vale na próxima requisição dele, com a sessão aberta.
- **CA1.10:** Dado um usuário ativo, quando o Administrador o desativa, então todas as sessões e todos os links pendentes dele caem na hora; ao reativar, ele volta a poder entrar.
- **CA1.11:** Dada uma conta bloqueada, quando o Administrador desbloqueia (com ou sem envio de link para nova senha), então a pessoa volta a entrar.
- **CA1.11b:** Dada uma conta bloqueada, quando a pessoa redefine a senha por um link válido, então a redefinição funciona e o bloqueio é zerado. "Esqueci a senha" também funciona para conta bloqueada.
- **CA1.12:** Dado um usuário, quando o Administrador o exclui digitando EXCLUIR, então nome, e-mail, hash da senha, sessões e links somem, o `id` fica e o histórico passa a dizer "Usuário excluído". O e-mail liberado pode ser convidado de novo.
- **CA1.12b:** Dada uma exclusão, quando se varrem `usuario`, `token`, `sessao` e `atividade`, então nenhum nome nem e-mail do excluído aparece (nem o e-mail novo de uma troca pendente), e as linhas de `atividade` seguem com o `id`.
- **CA1.13:** Dado um usuário logado, quando muda o nome, então vale na hora. Quando troca a senha informando a atual, as outras sessões caem, os outros links de redefinição e a troca de e-mail pendente morrem e chega o aviso.
- **CA1.13b:** Dado o pedido de troca de e-mail, quando a senha atual falta, então é recusado com 400 `validacao`; quando está errada, com 403 `senha_atual_incorreta`; nos dois casos nada é gravado nem enviado.
- **CA1.13c:** Dado o pedido de troca de e-mail com a senha atual certa, então nada muda até a confirmação no e-mail novo, e o endereço **antigo** recebe um aviso do pedido.
- **CA1.13d:** Dada a confirmação no e-mail novo, então o e-mail muda, o link deixa de funcionar, um aviso chega ao endereço antigo, os outros links pendentes são apagados e todas as sessões da pessoa caem (a confirmação vem do e-mail, sem sessão própria).
- **CA1.14:** Dado um usuário logado, quando abre Aparelhos, então vê só as próprias sessões, e pode desconectar uma ou "sair de todos os outros".
- **CA1.15:** Dado um Administrador, quando lista os usuários, então vê 25 por página, com filtro por situação (convite pendente, convite expirado, ativo, bloqueado, desativado). "Convite expirado" é a pessoa convidada sem nenhum link ainda válido, e continua assim depois da limpeza dos links vencidos.
- **CA1.16:** Dado um Administrador ativo que perdeu o acesso (por exemplo, a conta bloqueada sem outro Administrador), quando o desenvolvedor roda o comando de recuperação com o e-mail dele, então ele recebe um link de redefinição (nunca uma senha), e a ação fica registrada.

### Validação
- **CA2.1:** Dada uma senha com menos do mínimo, só letras, só números, igual ao e-mail, presente na lista de senhas comuns ou com mais de 128 caracteres, quando é enviada, então é recusada com 400 `validacao` e a mensagem do campo `senha` diz qual regra falhou. A lista ignora maiúsculas e variações de Unicode.
- **CA2.2:** Dado um e-mail com formato inválido, fora de ASCII ou maior que 254 caracteres, quando é enviado, então é recusado com 400. O e-mail é guardado sem espaços nas pontas e em minúsculas ("Ana@X.com" e "ana@x.com" são o mesmo).
- **CA2.3:** Dado um convite com e-mail já cadastrado (inclusive de usuário desativado), quando é enviado, então a resposta é 409 `conflito` com o erro no campo `email`.
- **CA2.4:** Dado um nome vazio, com mais de 120 caracteres, com quebra de linha, caractere de controle, `://` ou `www.`, ou um papel que não seja Administrador nem Editor, quando é enviado, então é recusado com 400 e o erro aponta o campo.
- **CA2.5:** Dado um link de convite, de redefinição ou de troca de e-mail inexistente, vencido, já usado ou de outro tipo, quando é usado, então a resposta é a mesma (400 `link_invalido`), sem dizer qual dos casos.
- **CA2.6:** Dado um login com campo vazio, quando é enviado, então o erro 400 aponta o campo. Dadas credenciais erradas, então a resposta é 401 `credenciais_invalidas` com a mensagem genérica.
- **CA2.7:** Dada a exclusão sem a confirmação EXCLUIR, quando é enviada, então é recusada com 400.
- **CA2.8:** Dado um campo desconhecido, `__proto__` ou `constructor` no corpo de qualquer rota desta fase (inclusive `papel`, `situacao` ou `email` em `PUT /minha-conta`), quando chega, então é recusado com 400. As mensagens de validação não repetem o valor enviado.
- **CA2.9:** Dado um link de convite, de redefinição ou de troca de e-mail de uma pessoa desativada, excluída ou fora do estado certo (inclusive desativada depois de emitido o link e antes de usá-lo), quando é usado, então a resposta é 400 `link_invalido` e nada acontece.
- **CA2.10:** Dado um usuário excluído, quando alguém tenta editar, desativar, reativar, desbloquear, reenviar convite ou excluir, então a resposta é 404. Ele não aparece na lista nem no total. Um `{id}` que não é um identificador válido, uma página fora do limite ou uma situação fora da lista recebem 400.
- **CA2.11:** Dado um nome com HTML, quando vai num e-mail, então aparece como texto puro, sem quebrar o e-mail nem o assunto.

### Permissões (anônimo, editor, administrador, desativado, sessão expirada)
- **CA3.1:** Dado alguém sem sessão, quando chama uma rota que exige login, então recebe 401 `nao_autenticado`.
- **CA3.2:** Dado um Editor, quando chama qualquer rota de Usuários, pela tela ou direto na API, então recebe 403 `sem_permissao`. Um Administrador é atendido.
- **CA3.3:** Dado um usuário desativado, quando usa uma sessão que tinha, então recebe 401 na próxima requisição; quando tenta entrar com a senha correta, recebe 403 `conta_desativada`; com senha errada, recebe a resposta genérica.
- **CA3.4:** Dada uma sessão expirada (8 h sem uso, 30 dias sem uso no "Manter conectado" ou o teto de 90 dias), quando é usada, então recebe 401 `sessao_expirada`, para a tela mostrar "Você foi desconectado". Sem cookie nenhum, é `nao_autenticado`.
- **CA3.5:** Dado um Editor promovido a Administrador (ou o contrário), quando faz a próxima requisição, então já vale o papel novo.
- **CA3.6:** Dada uma rota de escrita pública, quando o `Origin` está fora da lista, é `null`, é parecido com um permitido (prefixo ou sufixo), tem outro esquema ou outra porta, ou falta (e o `Referer`, lido como endereço, não bate), então a resposta é 403 `csrf_invalido`, sem fazer nada. Dada uma rota de escrita **autenticada**, a mesma regra vale e, além dela, o token anti-CSRF precisa estar certo e ser da própria sessão. Um token de outra sessão é recusado.
- **CA3.7:** Dado um id de sessão que não é do próprio usuário, quando ele tenta desconectá-la, então recebe 404.
- **CA3.8:** Dado um Administrador, quando tenta desativar, excluir ou rebaixar a si mesmo, então a ação é recusada (409 `acao_nao_permitida`). O mesmo vale para a ação que deixaria o sistema sem Administrador ativo.
- **CA3.9:** Dado um usuário com convite pendente, excluído ou sem senha, quando tenta entrar, então recebe a resposta genérica.
- **CA3.10:** A **matriz de autorização** cobre todas as rotas desta fase com os cinco papéis (anônimo, editor, administrador, desativado e sessão expirada), com o status esperado em cada célula; nas rotas públicas, desativado e sessão expirada dão o mesmo que anônimo. Um teste à parte cobre "papel certo, sem token CSRF".
- **CA3.11:** Dada a senha atual errada em "trocar senha" ou "trocar e-mail", então a resposta é 403 `senha_atual_incorreta`, nunca 401 (para a tela não mostrar "Você foi desconectado").
- **CA3.11b:** Dado um pedido de "trocar senha" ou "trocar e-mail" em andamento, quando a sessão de quem pediu cai antes de gravar (a dona trocou ou redefiniu a senha no meio), então nada muda (nem a senha, nem link de troca de e-mail nasce) e a resposta é 401 `sessao_expirada`. (Review-gate do bloco C, 30/11/2026.)
- **CA3.12:** Dada uma requisição com mais de um problema, então a ordem das respostas é: 401 (sessão), 403 (papel), 403 (origem e token), 400 (corpo).

### Concorrência
- **CA4.1:** Dados dois Administradores ativos, quando cada um desativa (ou rebaixa) o outro ao mesmo tempo, então ao final existe pelo menos um Administrador ativo, e um dos pedidos é recusado.
- **CA4.2:** Dado o mesmo link de convite (ou de redefinição) usado ao mesmo tempo em duas abas, então só um pedido tem sucesso e o outro recebe `link_invalido`.
- **CA4.3:** Dado o Administrador reenviando o convite enquanto a pessoa aceita o link antigo, então o resultado é um dos dois (aceita o antigo e o novo morre, ou o antigo morre), nunca os dois links valendo.
- **CA4.4:** Dados dois convites ao mesmo tempo para o mesmo e-mail, então um nasce (201) e o outro recebe 409.
- **CA4.5:** Dadas várias senhas erradas ao mesmo tempo para a mesma conta, então todas contam (nenhuma contagem se perde), a conta bloqueia depois da quinta e no máximo cinco senhas chegam a ser avaliadas, mesmo em paralelo.
- **CA4.6:** Dados dois logins ao mesmo tempo da mesma conta, então nascem duas sessões independentes.
- **CA4.7:** Dada a troca de e-mail confirmada para um endereço que outra pessoa acabou de receber em convite, então a unicidade vale e a confirmação é recusada com 409.
- **CA4.8:** Dada a desativação de um usuário com requisições dele em andamento, então a próxima requisição que chegar depois já é recusada.
- **CA4.9:** Dados seis pedidos de desativar ao mesmo tempo, então todos terminam sem 503 (a espera pela trava não esgota as conexões do banco).
- **CA4.10:** Dado um login ao mesmo tempo da desativação da mesma conta, então nenhuma sessão válida sobra depois da desativação, e reativar não a ressuscita.
- **CA4.11:** Dado aceitar convite ou redefinir senha ao mesmo tempo da desativação da mesma pessoa, então nenhuma sessão válida sobra, e reativar não a ressuscita.

### Limites
- **CA5.1:** Dadas senhas erradas seguidas em 15 min, então as cinco primeiras recebem 401 e a conta fica pausada por 15 min; durante a pausa, até a senha correta recebe 423 `conta_bloqueada` (a mesma resposta para e-mail que existe ou não). Passado o prazo, volta a aceitar. Um login certo zera a contagem. A resposta 423 sai sem calcular hash. O aviso "sua conta foi bloqueada" sai uma vez por bloqueio.
- **CA5.2:** Dado o quarto pedido de "esqueci a senha" na mesma hora para o mesmo e-mail, então a resposta é a mesma de sempre, mas nenhum e-mail sai. Dados 10 pedidos ao mesmo tempo, saem no máximo 3 e-mails.
- **CA5.3:** Dadas muitas tentativas do mesmo IP em login, "esqueci a senha", aceitar convite, redefinir, confirmar troca, trocar a senha ou pedir troca de e-mail em Minha conta, quando passam do limite, então recebem 429 `muitas_requisicoes` **antes** de qualquer hash (valor padrão na D24).
- **CA5.4:** Os limites de tamanho valem antes de qualquer processamento caro: nome até 120, e-mail até 254, senha até 128 caracteres, corpo das rotas de acesso até 10 KB.
- **CA5.5:** Dado um convite de 7 dias e um link de redefinição ou de troca de e-mail de 1 hora, quando passa o prazo (relógio controlado no teste), então o link deixa de valer; no último instante dentro do prazo ainda vale.
- **CA5.6:** Dadas mais de 25 pessoas cadastradas, quando se lista, então a lista é paginada de 25 em 25, com o total.
- **CA5.7:** Dados sessões, links, contadores de tentativa e registros de `atividade` com mais de 12 meses vencidos, inclusive em grande quantidade (100 mil linhas), quando a limpeza periódica roda, então eles somem em lotes, cada lote dentro do tempo limite do banco; o que ainda vale fica intacto.
- **CA5.8:** Dado o trabalho de hash no limite (fila cheia ou espera acima do prazo), quando chega mais um login, aceitar convite, redefinição ou troca de senha, então a resposta é 503 `indisponivel` imediata, com `Retry-After`, sem calcular o hash, e o resto da API segue respondendo.
- **CA5.9:** Dado um link inexistente, vencido ou de pessoa no estado errado, quando chega com uma senha, então não se calcula hash. Dada uma senha que não cumpre as regras, então o link **não** é consumido.
- **CA5.10:** Dadas senhas atuais erradas seguidas em "trocar senha" ou "trocar e-mail", então elas contam nas mesmas tentativas do login, e no limite a conta bloqueia e essas rotas também respondem 423.
- **CA5.11:** Dado o teto de e-mails por hora (convite, reenvio, troca de e-mail e link de senha enviado ao desbloquear; este último entrou no review-gate do bloco C, 30/11/2026) de uma pessoa, quando é ultrapassado, então a ação é recusada com 429 e nenhum e-mail sai.

### Falhas externas
- **CA6.1:** Dado o serviço de e-mail fora do ar ao convidar, quando o Administrador convida, então o usuário nasce com convite pendente e a resposta avisa que o e-mail não saiu, trazendo o link para copiar.
- **CA6.2:** Dado o serviço de e-mail fora do ar em "esqueci a senha", então a resposta é a mesma de sempre, a falha vai para o log de segurança sem o e-mail da pessoa, e o tempo de resposta não depende do envio.
- **CA6.3:** Dado o serviço de e-mail fora do ar ao enviar um aviso ("senha alterada", "conta bloqueada", avisos da troca de e-mail), então a ação principal não falha.
- **CA6.4:** Dado o banco fora do ar, quando qualquer rota desta fase é chamada, então a resposta é 503 `indisponivel`, sem detalhe interno.
- **CA6.5:** Dado o serviço de e-mail lento, quando a requisição envia e-mail, então ela não espera mais que o limite de tempo definido no plano (um serviço lento não prende o login nem as conexões do banco), e e-mails demais pendentes são descartados com registro no log, em vez de acumular.

### Anti-enumeração, tokens e registro
- **CA7.1:** Dados um e-mail que existe e um que não existe, quando alguém tenta entrar com senha errada, então status, corpo e cabeçalhos são iguais e o tempo de resposta é comparável. O mesmo vale para conta com convite pendente, desativada (senha errada) e para a quinta tentativa: o servidor faz o mesmo trabalho de hash em todos os casos sem hash válido. A resposta de conta bloqueada (423) é igual para e-mail que existe ou não e sai sem hash.
- **CA7.2:** Dado "esqueci a senha" com e-mail que existe ou não, então a resposta é igual e sai **antes** de qualquer consulta ao banco ou envio de e-mail.
- **CA7.3:** Dado um e-mail que **não existe**, quando chegam as mesmas tentativas seguidas, então as respostas e o bloqueio são iguais aos de um e-mail que existe (o bloqueio não revela quais e-mails existem).
- **CA7.4:** Dado um token (de sessão ou de e-mail), então o banco guarda só o hash, o token tem pelo menos 256 bits aleatórios, ele é achado pelo hash (sem comparar a parte do segredo) e as comparações em memória (CSRF) são em tempo constante.
- **CA7.5:** Dado um login feito com um cookie de sessão antigo ou forjado, então nasce um token novo (nunca se reaproveita o que o cliente mandou) e a sessão do cookie antigo, se existia, é apagada.
- **CA7.6:** O cookie de sessão sai com `HttpOnly`, `Secure`, `SameSite=Lax` e `Path=/` (no "Manter conectado", com validade igual ao tempo que resta), e as respostas desta fase saem com `Cache-Control: no-store`.
- **CA7.7:** Dado login (sucesso), falha de conta que existe, bloqueio (uma linha por bloqueio), aceite do convite, redefinição ou troca de senha, troca de e-mail, ação sobre usuário, exibição de link de convite ou ação dos comandos de instalação, então uma linha de `atividade` guarda quem, quando, o quê e o IP (D22), sem nome, e-mail, senha, token nem link. Falha de login de e-mail desconhecido vai só para o log de segurança.
- **CA7.8:** Nenhuma resposta de nenhuma rota desta fase traz hash de senha, hash de token, token ou campo interno (teste que percorre todas as respostas). O usuário na saída só tem `id`, `nome`, `email`, `papel`, `situacao`, `ultimoAcesso` e `criadoEm`.
- **CA7.9:** Percorridas todas as rotas, com e sem erro, nenhum log (da aplicação ou de segurança) contém senha, link, token, cookie, token CSRF nem e-mail.
- **CA7.10:** Dado o bloqueio da conta ou a troca de senha, então o aviso por e-mail sai depois da resposta, também no bloqueio.
- **CA7.11:** Dado um `X-Forwarded-For` de quem não é um proxy confiável, então ele é ignorado (limite por IP, `atividade` e sessão usam o IP da conexão).

## 5. Requisitos de segurança e performance

- **Segurança:**
  - alvo OWASP ASVS nível 2 (prompt, seção 7.1), com threat model no plano e revisão do `security-reviewer`; os desvios aceitos estão no §6;
  - senha só como hash Argon2id, dentro do limite do tamanho; nunca se calcula hash com uma conexão do banco aberta;
  - nenhuma senha, token ou link em log, resposta de erro ou `atividade`;
  - toda rota declara o papel exigido e entra na matriz de autorização (regra da Fase 0).
- **Performance** (20 requisições simultâneas, banco do `docker-compose`, medidor da Fase 0; também com o processo limitado a 1 e a 2 CPUs):
  - autenticar uma requisição custa **1 consulta** ao banco e adiciona **p95 < 15 ms**; o "último uso" da sessão é gravado depois da resposta, no máximo 1 vez por minuto;
  - login: **p95 < 800 ms** com 5 simultâneos (o hash é lento de propósito: cerca de 100 ms por tentativa, medido no plano), e o atraso do laço de eventos fica abaixo de 50 ms (p99) durante essa carga;
  - **50 logins simultâneos**: os que passam do teto recebem 503 em menos de 100 ms e uma rota pública de teste mantém **p95 < 300 ms** durante a carga;
  - listar 100 usuários: **p95 < 100 ms**.

## 6. Decisões ligadas a esta spec

**Decididas pelo responsável em 24/11/2026**
- **D21, "Manter conectado":** 30 dias sem uso, com teto de 90 dias desde o login.
- **D22, IP nas atividades:** guardar o IP, por 12 meses.
- **D26, falha no e-mail do primeiro Administrador:** o comando só falha, sem mostrar o link, e pode rodar de novo para reenviar.
- **D27, aviso ao e-mail antigo:** enviar ao pedir e ao confirmar a troca de e-mail.
- **D28, regra de senha:** manter a da especificação (8 com letras e números), configurável.
- **D30, 2FA:** fora da Fase 1, candidato da Fase 7 (antes da produção).

**Padrões adotados (podem seguir, configuráveis)**
- D3: bloqueio de 5 erros em 15 min, sessão de 8 h, convite de 7 dias, link de senha de 1 hora, link de troca de e-mail de 1 hora.
- D13: sem cidade aproximada; guarda-se navegador, sistema e IP.
- D23: "desbloquear com envio de senha nova" é entendido como **enviar o link para criar uma senha nova**. A senha em si nunca é enviada nem mostrada a ninguém.
- D24: limite por IP nas rotas de acesso, 20 tentativas por 15 min, além do limite por e-mail e do bloqueio por conta.
- D25: rotas que a especificação pede sem nome na tabela da API: confirmar a troca de e-mail e "sair de todos os outros". O estado "link expirado ou usado" do Primeiro acesso só aparece depois do envio da senha (não há rota que consulte o link antes).
- D31: o pedido de troca de e-mail responde 409 quando o endereço já existe (isso permite a quem está logado descobrir e-mails de colegas; aceito porque só a equipe convidada tem login). A confirmação sempre exige o link.
- D32: o comando de **recuperação** (`recuperar-admin`) não está na especificação; existe para o único Administrador nunca ficar sem acesso (conta bloqueada ou senha esquecida; se o e-mail cadastrado foi perdido, a saída é a intervenção no banco, documentada na T017).

- D33: a fila de e-mails e avisos vive em memória (perde o pendente se o processo reiniciar); descartar um aviso de segurança grava `atividade`. Não há tabela de saída durável nesta fase.

**Desvios do ASVS nível 2 aceitos pelo responsável**
- **2.1.1 e 2.1.9** (senha de 12 caracteres, sem regra de composição): mantida a regra da especificação (D28).
- **3.3.2** (reautenticar em até 12 h): o "Manter conectado" de 30 dias, com teto de 90, vem da especificação e de D21.
- **2.8 e 4.3.1** (verificação em duas etapas para quem administra): fora da Fase 1 (D30).

## 7. Checklist de spec pronta

- [x] Toda regra cita a seção de `docs/especificacao.md` (ou o prompt e a revisão).
- [x] Nenhuma regra inventada; dúvidas e padrões em `docs/decisoes-em-aberto.md` (D21 a D33).
- [x] Critérios Dado/Quando/Então cobrem: caminho feliz, validação, cada papel, concorrência, limites e falhas externas.
- [x] Metas de segurança e de performance com número.
- [x] Cada rota tem schema de entrada `.strict()` e de saída, papel exigido, limite de taxa e entrada na matriz (plano §2).
- [x] Cada índice e cada migration têm justificativa (plano §3).
- [x] STRIDE sem ameaça sem mitigação (plano §5; riscos aceitos marcados).
- [x] Todo critério de aceite tem teste e tarefa; toda tarefa remete a um critério (plano §6 e `tasks.md`).
- [x] Revisores de segurança e performance sem Crítico nem Alto (2ª rodada).
- [x] Zero `[PRECISA ESCLARECER]`.
- [x] Aprovação do responsável (24/11/2026).

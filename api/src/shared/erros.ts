// Erros de domínio da API (spec 000; plano §3, "Formato de erro"). O código de máquina de cada um
// é o que vai no campo "erro" da resposta; a mensagem é para pessoas e nunca traz detalhe interno.
// O plugin de erros (src/plugins/erros.ts) transforma cada um na resposta com o status certo.

export abstract class ErroDeDominio extends Error {
  /** Código de máquina, ex.: "conflito". */
  abstract readonly codigo: string;
  /** Status HTTP da resposta. */
  abstract readonly status: number;

  constructor(
    mensagem: string,
    /** Erro por campo, para a tela mostrar no lugar certo. */
    readonly campos: Record<string, string> = {},
  ) {
    super(mensagem);
  }
}

/** Dados de entrada inválidos: 400. */
export class ErroDeValidacao extends ErroDeDominio {
  override readonly name = "ErroDeValidacao";
  readonly codigo = "validacao";
  readonly status = 400;

  constructor(campos: Record<string, string> = {}) {
    super("Há dados inválidos. Confira os campos marcados.", campos);
  }
}

/** Sem sessão válida para uma rota que não é pública: 401. */
export class ErroNaoAutenticado extends ErroDeDominio {
  override readonly name = "ErroNaoAutenticado";
  readonly codigo = "nao_autenticado";
  readonly status = 401;

  constructor() {
    super("Entre na sua conta para continuar.");
  }
}

/** Havia um cookie de sessão, mas ele não vale mais (vencida, apagada ou de pessoa que não está ativa): 401. */
export class ErroSessaoExpirada extends ErroDeDominio {
  override readonly name = "ErroSessaoExpirada";
  readonly codigo = "sessao_expirada";
  readonly status = 401;

  constructor() {
    super("Você foi desconectado. Entre na sua conta de novo.");
  }
}

/** Logado, mas o papel não alcança a rota: 403 (CA3.2). */
export class ErroSemPermissao extends ErroDeDominio {
  override readonly name = "ErroSemPermissao";
  readonly codigo = "sem_permissao";
  readonly status = 403;

  constructor() {
    super("Você não tem permissão para fazer isso.");
  }
}

/** Escrita vinda de uma origem não permitida, ou sem o token anti-CSRF da sessão: 403 (RN21, CA3.6). */
export class ErroCsrfInvalido extends ErroDeDominio {
  override readonly name = "ErroCsrfInvalido";
  readonly codigo = "csrf_invalido";
  readonly status = 403;

  constructor() {
    // Nunca diz qual origem era a esperada nem qual dos dois testes falhou.
    super("Não foi possível confirmar a origem do pedido. Recarregue a página e tente de novo.");
  }
}

/**
 * A ação é recusada pela regra de negócio, e não por formato ou permissão: agir sobre si mesmo, deixar o sistema
 * sem Administrador ativo, desativar quem não está ativo...: 409.
 */
export class ErroAcaoNaoPermitida extends ErroDeDominio {
  override readonly name = "ErroAcaoNaoPermitida";
  readonly codigo = "acao_nao_permitida";
  readonly status = 409;

  constructor(mensagem = "Esta ação não é permitida.") {
    super(mensagem);
  }
}

/** Rota ou recurso que não existe: 404. */
export class ErroNaoEncontrado extends ErroDeDominio {
  override readonly name = "ErroNaoEncontrado";
  readonly codigo = "nao_encontrado";
  readonly status = 404;

  constructor() {
    super("Não encontramos o que você procura.");
  }
}

/** Dado que já existe (unicidade) ou versão desatualizada: 409. */
export class ErroDeConflito extends ErroDeDominio {
  override readonly name = "ErroDeConflito";
  readonly codigo = "conflito";
  readonly status = 409;

  constructor(campos: Record<string, string> = {}, mensagem = "Já existe um registro com estes dados.") {
    super(mensagem, campos);
  }
}

/** Corpo da requisição acima do limite da rota: 413. */
export class ErroMuitoGrande extends ErroDeDominio {
  override readonly name = "ErroMuitoGrande";
  readonly codigo = "muito_grande";
  readonly status = 413;

  constructor() {
    super("O envio passou do tamanho permitido.");
  }
}

/** Corpo num formato que a rota não aceita (a API só aceita JSON): 415. */
export class ErroTipoNaoSuportado extends ErroDeDominio {
  override readonly name = "ErroTipoNaoSuportado";
  readonly codigo = "tipo_nao_suportado";
  readonly status = 415;

  constructor() {
    super("Formato não aceito. Envie os dados em JSON.");
  }
}

/**
 * Link de e-mail (convite, redefinição ou troca de e-mail) inexistente, vencido, já usado, de outro tipo ou de
 * pessoa no estado errado: a MESMA resposta para todos esses casos (CA2.5, CA2.9), sem dizer qual: 400.
 */
export class ErroLinkInvalido extends ErroDeDominio {
  override readonly name = "ErroLinkInvalido";
  readonly codigo = "link_invalido";
  readonly status = 400;

  constructor() {
    super("Este link não é válido ou já foi usado. Peça um novo.");
  }
}

/** E-mail ou senha errados (a mesma resposta para e-mail que não existe, convite pendente, etc.): 401. */
export class ErroCredenciaisInvalidas extends ErroDeDominio {
  override readonly name = "ErroCredenciaisInvalidas";
  readonly codigo = "credenciais_invalidas";
  readonly status = 401;

  constructor() {
    super("E-mail ou senha incorretos.");
  }
}

/** Senha certa, mas a conta está desativada: 403 (só aparece DEPOIS de a senha estar certa, RN12). */
export class ErroContaDesativada extends ErroDeDominio {
  override readonly name = "ErroContaDesativada";
  readonly codigo = "conta_desativada";
  readonly status = 403;

  constructor() {
    super("Esta conta está desativada. Fale com um administrador.");
  }
}

/**
 * A senha ATUAL, pedida para trocar a senha ou o e-mail, está errada: 403, nunca 401 (para a tela não mostrar
 * "Você foi desconectado"). Conta nas mesmas tentativas do login (CA3.11, CA5.10).
 */
export class ErroSenhaAtualIncorreta extends ErroDeDominio {
  override readonly name = "ErroSenhaAtualIncorreta";
  readonly codigo = "senha_atual_incorreta";
  readonly status = 403;

  constructor() {
    super("A senha atual está incorreta.");
  }
}

/** Erros demais seguidos: a conta (ou o e-mail, exista ou não) está em pausa: 423. */
export class ErroContaBloqueada extends ErroDeDominio {
  override readonly name = "ErroContaBloqueada";
  readonly codigo = "conta_bloqueada";
  readonly status = 423;

  constructor() {
    super("Muitas tentativas seguidas. Aguarde alguns minutos e tente de novo.");
  }
}

/** Requisições demais do mesmo cliente em pouco tempo: 429 (com Retry-After). */
export class ErroMuitasRequisicoes extends ErroDeDominio {
  override readonly name = "ErroMuitasRequisicoes";
  readonly codigo = "muitas_requisicoes";
  readonly status = 429;

  constructor() {
    super("Muitas requisições em pouco tempo. Aguarde um instante e tente de novo.");
  }
}

/**
 * O tipo de um P2028 (transação interativa recusada pelo Prisma), só para o log da aplicação: "não começou" (pool
 * cheio) e "prazo vencido" (travas disputadas) são passageiros; "transação fechada" (usar a transação depois do
 * fim) é defeito de programação. Para o cliente, os três são o mesmo 503.
 */
export type TipoDaTransacao = "nao_comecou" | "prazo_vencido" | "transacao_fechada" | "outro";

/**
 * O serviço não deu conta agora (pool sem conexão livre, banco fora do ar, fila de hash cheia): 503.
 * Com `retryAfterSegundos`, a resposta manda esperar esse tempo (cabeçalho Retry-After).
 */
export class ErroIndisponivel extends ErroDeDominio {
  override readonly name = "ErroIndisponivel";
  readonly codigo = "indisponivel";
  readonly status = 503;
  readonly retryAfterSegundos?: number;
  /** Só quando veio de um P2028: o tipo, para o log (nunca vai na resposta). */
  readonly transacao?: TipoDaTransacao;

  constructor(retryAfterSegundos?: number, detalhes: { transacao?: TipoDaTransacao } = {}) {
    super("O serviço está indisponível no momento. Tente de novo em instantes.");
    if (retryAfterSegundos !== undefined) this.retryAfterSegundos = retryAfterSegundos;
    if (detalhes.transacao) this.transacao = detalhes.transacao;
  }
}

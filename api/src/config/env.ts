// Configuração da API (spec 000, T006; plano §3; CA1.1, CA4.5–CA4.7).
// Lê as variáveis de ambiente uma vez, no início. Com qualquer uma faltando ou inválida, lança
// ErroDeConfiguracao e a API não sobe. A mensagem cita só os NOMES das variáveis e o motivo,
// nunca o valor (que pode ser uma senha). Na dúvida, o padrão é o mais fechado.
// Variáveis que a API não conhece (ex.: as do docker-compose) são ignoradas.
import { BlockList, isIP } from "node:net";
import { z } from "zod";

export type Ambiente = "development" | "test" | "production";
export type NivelDoLog = "fatal" | "error" | "warn" | "info" | "debug";

export interface Configuracao {
  ambiente: Ambiente;
  urlDoBanco: string;
  /** Origens exatas que podem chamar a API pelo navegador (CORS). */
  origensDoCors: string[];
  /** IPs ou faixas (CIDR) dos proxies em que se confia para saber o IP do cliente. */
  proxiesConfiaveis: string[];
  limiteGeralPorMinuto: number;
  /** Só para a medição de performance; sempre vazia em produção. */
  ipsForaDoLimite: string[];
  docsHabilitado: boolean;
  nivelDoLog: NivelDoLog;
  /** IP em que a API escuta. Padrão 127.0.0.1: só a própria máquina (o Caddy, na VPS). */
  endereco: string;
  /** Porta em que a API escuta (0: o sistema escolhe uma livre, usado nos testes). */
  porta: number;
  acesso: ConfiguracaoDeAcesso;
  email: ConfiguracaoDeEmail;
}

/** Acesso e usuários (spec 002, plano §4). Prazos em minutos ou dias, como o nome diz. */
export interface ConfiguracaoDeAcesso {
  /** Base64 de pelo menos 32 bytes. Dele saem as subchaves do CSRF e do identificador do e-mail. */
  segredo: string;
  /** Origens exatas que podem escrever na administração (vazia só em teste). */
  origensDaAdmin: string[];
  /** Base dos links dos e-mails (ex.: https://bahiafalcao.com.br/admin), sem barra no fim. */
  urlDaAdmin: string;
  senhaMinimo: number;
  sessao: { inatividadeMin: number; lembrarDias: number; tetoDias: number };
  conviteDias: number;
  linkSenhaMin: number;
  linkEmailMin: number;
  bloqueio: { tentativas: number; janelaMin: number; pausaMin: number };
  /** Tentativas por IP em 15 min nas rotas de acesso (D24). */
  limiteAcessoPorIp: number;
  /** Teto global do trabalho de hash de senha por segundo. */
  limiteHashesPorSegundo: number;
  /** E-mails por hora por pessoa que dispara convite, reenvio ou troca de e-mail. */
  limiteEmailsPorHora: number;
}

export interface ConfiguracaoDeEmail {
  provedor: "mailpit" | "resend";
  remetente: string;
  /** Só com o provedor resend. Nunca vai para log nem resposta. */
  resendApiKey?: string;
  mailpitUrl: string;
  /** "usuario:senha" do Mailpit protegido (MP_UI_AUTH). Segredo: nunca vai para log nem resposta. */
  mailpitAuth?: string;
}

/** As variáveis que a API lê, na ordem em que os erros são listados. */
export const VARIAVEIS_DA_API = [
  "NODE_ENV",
  "DATABASE_URL",
  "CORS_ORIGENS",
  "TRUST_PROXY",
  "LIMITE_GERAL_POR_MIN",
  "LIMITE_IGNORAR_IPS",
  "DOCS_HABILITADO",
  "LOG_NIVEL",
  "ENDERECO",
  "PORTA",
  "SEGREDO_DA_APLICACAO",
  "ORIGENS_DA_ADMIN",
  "URL_DA_ADMIN",
  "EMAIL_PROVEDOR",
  "EMAIL_REMETENTE",
  "RESEND_API_KEY",
  "MAILPIT_URL",
  "MAILPIT_AUTH",
  "SESSAO_INATIVIDADE_MIN",
  "SESSAO_LEMBRAR_DIAS",
  "SESSAO_TETO_DIAS",
  "CONVITE_DIAS",
  "LINK_SENHA_MIN",
  "LINK_EMAIL_MIN",
  "SENHA_MINIMO",
  "BLOQUEIO_TENTATIVAS",
  "BLOQUEIO_JANELA_MIN",
  "BLOQUEIO_PAUSA_MIN",
  "LIMITE_ACESSO_POR_IP",
  "LIMITE_HASHES_POR_SEGUNDO",
  "LIMITE_EMAILS_POR_HORA",
] as const;
type Variavel = (typeof VARIAVEIS_DA_API)[number];

export class ErroDeConfiguracao extends Error {
  override readonly name = "ErroDeConfiguracao";
  constructor(
    /** As variáveis com problema, na ordem de VARIAVEIS_DA_API. */
    readonly variaveis: Variavel[],
    motivos: string[],
  ) {
    super(`Configuração inválida da API. Corrija no api/.env: ${motivos.join("; ")}.`);
  }
}

const lista = (texto: string | undefined): string[] =>
  (texto ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

/**
 * Prefixo mínimo de uma faixa de proxies: uma faixa mais larga (como 0.0.0.0/0) confiaria em
 * quase toda a internet, e qualquer um forjaria o IP do cliente.
 */
const PREFIXO_MINIMO_IPV4 = 8;
const PREFIXO_MINIMO_IPV6 = 32;
/**
 * O IPv4 também aparece dentro do IPv6 (::ffff:a.b.c.d, o espaço ::ffff:0:0/96). Uma faixa IPv6
 * que cubra esse espaço, ou parte larga dele, confiaria em todo IPv4: ali, o mínimo é /104 (o /8
 * do IPv4 somado aos 96 bits do prefixo).
 */
const PREFIXO_MINIMO_NO_IPV4_MAPEADO = 104;
const IPV4_MAPEADO = new BlockList();
IPV4_MAPEADO.addSubnet("::ffff:0:0", 96, "ipv6");

/** A faixa IPv6 cobre o espaço do IPv4 mapeado, ou fica dentro dele, larga demais? */
function cobreIpv4Demais(rede: string, bits: number): boolean {
  if (bits >= PREFIXO_MINIMO_NO_IPV4_MAPEADO) return false;
  const faixa = new BlockList();
  faixa.addSubnet(rede, bits, "ipv6");
  return faixa.check("::ffff:0:0", "ipv6") || IPV4_MAPEADO.check(rede, "ipv6");
}

/** "10.0.0.1" ou "172.16.0.0/12" (IPv4 ou IPv6), sem faixa larga demais (nem no IPv4 mapeado). */
function ehIpOuFaixa(texto: string): boolean {
  const [ip = "", prefixo, ...resto] = texto.split("/");
  const versao = isIP(ip);
  if (!versao || resto.length) return false;
  if (prefixo === undefined) return true;
  const bits = Number(prefixo);
  const [minimo, maximo] = versao === 4 ? [PREFIXO_MINIMO_IPV4, 32] : [PREFIXO_MINIMO_IPV6, 128];
  if (!/^\d{1,3}$/.test(prefixo) || bits < minimo || bits > maximo) return false;
  return versao === 4 || !cobreIpv4Demais(ip, bits);
}

/** Origem exata (sem caminho nem barra no fim, em minúsculas): https, ou http://localhost em desenvolvimento. */
function ehOrigemPermitida(origem: string, ambiente: Ambiente): boolean {
  if (!URL.canParse(origem)) return false;
  const url = new URL(origem);
  if (url.origin !== origem) return false;
  if (url.protocol === "https:") return true;
  return ambiente === "development" && url.protocol === "http:" && url.hostname === "localhost";
}

/**
 * Base64 de pelo menos 32 bytes e com cara de aleatório: 32 bytes iguais (ou quase) não passam. O
 * texto de exemplo do .env.example também não. Um segredo vindo de `randomBytes(32)` tem uns 30
 * valores diferentes; o piso de 16 só barra o que é claramente fraco.
 */
function ehSegredoValido(texto: string): boolean {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(texto)) return false;
  const bytes = Buffer.from(texto, "base64");
  return bytes.length >= 32 && new Set(bytes).size >= 16;
}

/** Espaço, tabulação, quebra de linha e outros controles: o parser de URL os "limpa", o texto bruto não. */
const temCaractereEscondido = (texto: string) => /[\u0000- \u007f]/.test(texto);

/** https://…/caminho, sem barra no fim, consulta ou fragmento; http://localhost só em development. */
function ehUrlDaAdmin(texto: string, ambiente: Ambiente): boolean {
  if (temCaractereEscondido(texto) || !URL.canParse(texto) || /[?#]/.test(texto) || texto.endsWith("/")) return false;
  const url = new URL(texto);
  if (url.username || url.password) return false;
  if (url.protocol === "https:") return true;
  return ambiente === "development" && url.protocol === "http:" && url.hostname === "localhost";
}

/** O remetente entra no campo From do provedor ("Nome <remetente>"): só o formato simples, sem < > " , ou espaço. */
function ehRemetente(texto: string): boolean {
  const partes = texto.split("@");
  const [local, dominio] = partes;
  if (texto.length > 254 || partes.length !== 2 || !local || !dominio) return false;
  const rotulos = dominio.split(".");
  return (
    /^[A-Za-z0-9._+-]+$/.test(local) && rotulos.length >= 2 && rotulos.every((rotulo) => /^[A-Za-z0-9-]+$/.test(rotulo))
  );
}

/** http(s) sem usuário e senha na URL (a senha do Mailpit vai em MAILPIT_AUTH) e sem caractere escondido. */
function ehUrlHttp(texto: string): boolean {
  if (temCaractereEscondido(texto) || !URL.canParse(texto)) return false;
  const url = new URL(texto);
  return /^https?:$/.test(url.protocol) && !url.username && !url.password;
}

/** Variável opcional com um número inteiro de `minimo` a `maximo`. */
const inteiro = (minimo: number, maximo: number) =>
  z
    .string()
    .optional()
    .refine(
      (valor) => valor === undefined || (/^\d{1,6}$/.test(valor) && Number(valor) >= minimo && Number(valor) <= maximo),
      {
        error: `um número inteiro de ${String(minimo)} a ${String(maximo)}`,
      },
    );

const urlPostgres = (texto: string) =>
  /^postgres(ql)?:\/\//.test(texto) && URL.canParse(texto) && new URL(texto).hostname !== "";

// Primeira camada: cada variável sozinha. As mensagens são nossas, para nunca repetirem o valor.
const esquema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"], { error: "use development, test ou production" }),
  DATABASE_URL: z
    .string({ error: "obrigatória" })
    .refine(urlPostgres, { error: "precisa ser uma URL postgresql://usuario:senha@servidor:porta/banco" }),
  CORS_ORIGENS: z.string().optional(),
  TRUST_PROXY: z
    .string()
    .optional()
    .refine((valor) => lista(valor).every(ehIpOuFaixa), {
      error:
        "só IPs ou faixas (CIDR, de /8 no IPv4, /32 no IPv6 e /104 no IPv4 mapeado para cima), separados por vírgula; true e número de saltos são recusados",
    }),
  LIMITE_GERAL_POR_MIN: z
    .string()
    .optional()
    .refine((valor) => valor === undefined || (/^\d+$/.test(valor) && Number(valor) >= 10 && Number(valor) <= 10_000), {
      error: "um número inteiro de 10 a 10000",
    }),
  LIMITE_IGNORAR_IPS: z
    .string()
    .optional()
    .refine((valor) => lista(valor).every((ip) => isIP(ip) !== 0), { error: "só IPs, separados por vírgula" }),
  DOCS_HABILITADO: z.enum(["true", "false"], { error: "use true ou false" }).optional(),
  LOG_NIVEL: z
    .enum(["fatal", "error", "warn", "info", "debug"], { error: "use fatal, error, warn, info ou debug" })
    .optional(),
  ENDERECO: z
    .string()
    .optional()
    .refine((valor) => valor === undefined || isIP(valor) !== 0, { error: "um IP (ex.: 127.0.0.1)" }),
  PORTA: z
    .string()
    .optional()
    .refine((valor) => valor === undefined || (/^\d{1,5}$/.test(valor) && Number(valor) <= 65_535), {
      error: "um número de 0 a 65535",
    }),
  SEGREDO_DA_APLICACAO: z
    .string({ error: "obrigatória" })
    .refine(ehSegredoValido, { error: "base64 de pelo menos 32 bytes (gere com crypto.randomBytes(32))" }),
  ORIGENS_DA_ADMIN: z.string().optional(),
  URL_DA_ADMIN: z.string({ error: "obrigatória" }),
  EMAIL_PROVEDOR: z.enum(["mailpit", "resend"], { error: "use mailpit ou resend" }).optional(),
  EMAIL_REMETENTE: z
    .string()
    .optional()
    .refine((valor) => valor === undefined || ehRemetente(valor), {
      error: "um e-mail (ex.: nao-responda@bahiafalcao.com.br)",
    }),
  RESEND_API_KEY: z.string().optional(),
  MAILPIT_URL: z
    .string()
    .optional()
    .refine((valor) => valor === undefined || ehUrlHttp(valor), {
      error: "uma URL http ou https (ex.: http://127.0.0.1:8025)",
    }),
  MAILPIT_AUTH: z
    .string()
    .optional()
    .refine((valor) => valor === undefined || valor === "" || /^[^:\s]+:\S+$/.test(valor), {
      error: "usuario:senha (ex.: ana:uma-senha)",
    }),
  SESSAO_INATIVIDADE_MIN: inteiro(5, 1440),
  SESSAO_LEMBRAR_DIAS: inteiro(1, 90),
  SESSAO_TETO_DIAS: inteiro(1, 365),
  CONVITE_DIAS: inteiro(1, 30),
  LINK_SENHA_MIN: inteiro(5, 1440),
  LINK_EMAIL_MIN: inteiro(5, 1440),
  SENHA_MINIMO: inteiro(8, 64),
  BLOQUEIO_TENTATIVAS: inteiro(3, 20),
  BLOQUEIO_JANELA_MIN: inteiro(1, 1440),
  BLOQUEIO_PAUSA_MIN: inteiro(1, 1440),
  LIMITE_ACESSO_POR_IP: inteiro(5, 1000),
  LIMITE_HASHES_POR_SEGUNDO: inteiro(8, 1000),
  LIMITE_EMAILS_POR_HORA: inteiro(1, 200),
});

/** O número da variável, ou o padrão quando ela não foi informada (já validada pelo esquema). */
const numero = (valor: string | undefined, padrao: number) => (valor === undefined ? padrao : Number(valor));

export function lerConfiguracao(env: Record<string, string | undefined>): Configuracao {
  const problemas = new Map<Variavel, string>();
  const anotar = (variavel: Variavel, motivo: string) => {
    if (!problemas.has(variavel)) problemas.set(variavel, motivo);
  };

  const lido = esquema.safeParse(env);
  if (!lido.success) {
    for (const problema of lido.error.issues) {
      anotar(problema.path[0] as Variavel, problema.message);
    }
  }

  // Segunda camada: regras que dependem do ambiente (só quando ele é válido).
  const ambiente = lido.success
    ? lido.data.NODE_ENV
    : z.enum(["development", "test", "production"]).safeParse(env["NODE_ENV"]).data;
  if (ambiente) {
    if (!lista(env["CORS_ORIGENS"]).every((origem) => ehOrigemPermitida(origem, ambiente))) {
      anotar(
        "CORS_ORIGENS",
        "só origens exatas com https:// (sem barra no fim nem maiúsculas); http://localhost só em development",
      );
    }
    if (ambiente === "production" && lista(env["LIMITE_IGNORAR_IPS"]).length) {
      anotar("LIMITE_IGNORAR_IPS", "proibida em produção (serve só para medir performance)");
    }
    if (ambiente === "production" && env["DOCS_HABILITADO"] === "true") {
      anotar("DOCS_HABILITADO", "proibida em produção até o /docs exigir login de Administrador");
    }

    // Acesso e usuários (spec 002).
    const origensDaAdmin = lista(env["ORIGENS_DA_ADMIN"]);
    const origensDoCors = lista(env["CORS_ORIGENS"]);
    if (ambiente !== "test" && origensDaAdmin.length === 0) {
      anotar("ORIGENS_DA_ADMIN", "obrigatória fora de teste: as origens exatas do site da administração");
    } else if (!origensDaAdmin.every((origem) => ehOrigemPermitida(origem, ambiente))) {
      anotar(
        "ORIGENS_DA_ADMIN",
        "só origens exatas com https:// (sem barra no fim nem maiúsculas); http://localhost só em development",
      );
    } else if (
      origensDoCors.length &&
      origensDoCors.every((origem) => ehOrigemPermitida(origem, ambiente)) &&
      !origensDaAdmin.every((origem) => origensDoCors.includes(origem))
    ) {
      anotar("ORIGENS_DA_ADMIN", "cada origem precisa estar também em CORS_ORIGENS");
    }
    if (env["URL_DA_ADMIN"] !== undefined && !ehUrlDaAdmin(env["URL_DA_ADMIN"], ambiente)) {
      anotar(
        "URL_DA_ADMIN",
        "uma URL https sem barra no fim, consulta nem fragmento; http://localhost só em development",
      );
    }
    const provedor = env["EMAIL_PROVEDOR"] ?? "mailpit";
    if (ambiente === "production" && provedor === "mailpit") {
      anotar("EMAIL_PROVEDOR", "em produção use resend (o Mailpit é só local)");
    }
    if (provedor === "resend" && !env["RESEND_API_KEY"]?.trim()) {
      anotar("RESEND_API_KEY", "obrigatória com EMAIL_PROVEDOR=resend");
    }
  }
  if (numero(env["SESSAO_LEMBRAR_DIAS"], 30) > numero(env["SESSAO_TETO_DIAS"], 90)) {
    anotar("SESSAO_LEMBRAR_DIAS", "não pode passar de SESSAO_TETO_DIAS");
  }

  if (problemas.size || !lido.success) {
    const variaveis = VARIAVEIS_DA_API.filter((variavel) => problemas.has(variavel));
    throw new ErroDeConfiguracao(
      variaveis,
      variaveis.map((variavel) => `${variavel} (${problemas.get(variavel) ?? "inválida"})`),
    );
  }

  const dados = lido.data;
  return {
    ambiente: dados.NODE_ENV,
    urlDoBanco: dados.DATABASE_URL,
    origensDoCors: lista(dados.CORS_ORIGENS),
    proxiesConfiaveis: lista(dados.TRUST_PROXY),
    limiteGeralPorMinuto: dados.LIMITE_GERAL_POR_MIN === undefined ? 300 : Number(dados.LIMITE_GERAL_POR_MIN),
    ipsForaDoLimite: lista(dados.LIMITE_IGNORAR_IPS),
    docsHabilitado: dados.DOCS_HABILITADO === "true",
    nivelDoLog: dados.LOG_NIVEL ?? "info",
    endereco: dados.ENDERECO ?? "127.0.0.1",
    porta: dados.PORTA === undefined ? 3333 : Number(dados.PORTA),
    acesso: {
      segredo: dados.SEGREDO_DA_APLICACAO,
      origensDaAdmin: lista(dados.ORIGENS_DA_ADMIN),
      urlDaAdmin: dados.URL_DA_ADMIN,
      senhaMinimo: numero(dados.SENHA_MINIMO, 8),
      sessao: {
        inatividadeMin: numero(dados.SESSAO_INATIVIDADE_MIN, 480),
        lembrarDias: numero(dados.SESSAO_LEMBRAR_DIAS, 30),
        tetoDias: numero(dados.SESSAO_TETO_DIAS, 90),
      },
      conviteDias: numero(dados.CONVITE_DIAS, 7),
      linkSenhaMin: numero(dados.LINK_SENHA_MIN, 60),
      linkEmailMin: numero(dados.LINK_EMAIL_MIN, 60),
      bloqueio: {
        tentativas: numero(dados.BLOQUEIO_TENTATIVAS, 5),
        janelaMin: numero(dados.BLOQUEIO_JANELA_MIN, 15),
        pausaMin: numero(dados.BLOQUEIO_PAUSA_MIN, 15),
      },
      limiteAcessoPorIp: numero(dados.LIMITE_ACESSO_POR_IP, 20),
      limiteHashesPorSegundo: numero(dados.LIMITE_HASHES_POR_SEGUNDO, 10),
      limiteEmailsPorHora: numero(dados.LIMITE_EMAILS_POR_HORA, 20),
    },
    email: {
      provedor: dados.EMAIL_PROVEDOR ?? "mailpit",
      remetente: dados.EMAIL_REMETENTE ?? "nao-responda@bahiafalcao.com.br",
      ...(dados.EMAIL_PROVEDOR === "resend" && dados.RESEND_API_KEY && { resendApiKey: dados.RESEND_API_KEY }),
      mailpitUrl: dados.MAILPIT_URL ?? "http://127.0.0.1:8025",
      ...(dados.MAILPIT_AUTH && { mailpitAuth: dados.MAILPIT_AUTH }),
    },
  };
}

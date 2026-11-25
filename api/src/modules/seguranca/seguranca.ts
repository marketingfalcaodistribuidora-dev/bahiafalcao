// Log de segurança (spec 002, T009; RN27; CA7.9): um logger filho à parte (`canal: "seguranca"`, que o
// coletor de logs da produção separa por esse campo; Fase 7), só com campos de uma lista permitida:
// evento, IP, id da requisição, id da pessoa e um identificador derivado do e-mail. NUNCA o e-mail,
// a senha, o link, o token, o cookie nem o CSRF. O identificador é um HMAC com uma subchave própria
// (`derivarSubchaves(...).email`): não se desfaz e não deixa testar um dicionário de e-mails.
import { createHmac } from "node:crypto";
import type { FastifyBaseLogger } from "fastify";

/** Eventos que pedem atenção saem em `warn`; o resto em `info`. */
const EVENTOS_DE_ALERTA = new Set([
  "conta_bloqueada",
  "login_bloqueado",
  "csrf_invalido",
  "email_falhou",
  "aviso_descartado",
  "tentativas_desconhecidas_acima_do_limite",
]);

export interface CamposDeSeguranca {
  ip?: string | undefined;
  requisicaoId?: string | undefined;
  usuarioId?: string | undefined;
  /** Identificador derivado do e-mail (`identificadorDoEmail`), nunca o e-mail. */
  ident?: string | undefined;
}

export interface LogDeSeguranca {
  registrar(evento: string, campos?: CamposDeSeguranca): void;
}

/** 128 bits (32 hexadecimais) do HMAC do e-mail normalizado: o bastante para distinguir, curto para o log. */
export function identificadorDoEmail(chaveDoEmail: Buffer, emailNormalizado: string): string {
  return createHmac("sha256", chaveDoEmail).update(emailNormalizado).digest("hex").slice(0, 32);
}

export function criarLogDeSeguranca(logger: Pick<FastifyBaseLogger, "child">): LogDeSeguranca {
  const filho = logger.child({ canal: "seguranca" });
  return {
    registrar(evento, campos = {}) {
      // Só a lista permitida passa; qualquer outro campo (mesmo burlando o tipo) é descartado.
      const permitidos = {
        ...(typeof campos.ip === "string" && { ip: campos.ip }),
        ...(typeof campos.requisicaoId === "string" && { requisicaoId: campos.requisicaoId }),
        ...(typeof campos.usuarioId === "string" && { usuarioId: campos.usuarioId }),
        ...(typeof campos.ident === "string" && { ident: campos.ident }),
      };
      const dados = { evento, ...permitidos };
      if (EVENTOS_DE_ALERTA.has(evento)) filho.warn(dados, evento);
      else filho.info(dados, evento);
    },
  };
}

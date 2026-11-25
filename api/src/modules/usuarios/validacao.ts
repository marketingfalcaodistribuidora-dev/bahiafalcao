// Validação dos campos de usuário (spec 002, T011; CA2.2, CA2.4, CA5.4): nome e e-mail com os limites do
// plano, antes de qualquer processamento caro. O nome vai em e-mails de texto puro e em telas: nada de
// quebra de linha, caractere de controle ou de formato do Unicode (bidi, largura zero), nem `://` ou `www.`
// (nada de link no e-mail oficial). O e-mail de convite é só ASCII, sem a "forma que o parser limpa".
import { z } from "zod";

export const LIMITE_DO_NOME = 120;
export const LIMITE_DO_EMAIL = 254;

const TEM_CONTROLE_OU_FORMATO = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/** Nome de pessoa: 1 a 120 caracteres, uma linha só, sem endereço de internet. */
export function nomeValido(texto: string): boolean {
  const nome = texto.trim();
  if (nome.length < 1 || nome.length > LIMITE_DO_NOME) return false;
  if (TEM_CONTROLE_OU_FORMATO.test(nome)) return false;
  const minusculo = nome.toLowerCase();
  return !minusculo.includes("://") && !minusculo.includes("www.");
}

const LOCAL = /^[A-Za-z0-9._%+-]{1,64}$/;
const CARACTERES_DO_ROTULO = /^[A-Za-z0-9-]+$/;

/** Um pedaço do domínio: 1 a 63 caracteres de letra, número ou hífen, sem hífen nas pontas. */
const rotuloValido = (rotulo: string) =>
  rotulo.length >= 1 &&
  rotulo.length <= 63 &&
  CARACTERES_DO_ROTULO.test(rotulo) &&
  !rotulo.startsWith("-") &&
  !rotulo.endsWith("-");

/** E-mail só em ASCII, com o formato simples (parte local, @ e um domínio com pelo menos um ponto). */
export function emailAsciiValido(texto: string): boolean {
  const email = texto.trim();
  if (email.length > LIMITE_DO_EMAIL) return false;
  const partes = email.split("@");
  const [local, dominio] = partes;
  if (partes.length !== 2 || !local || !dominio) return false;
  const rotulos = dominio.split(".");
  return LOCAL.test(local) && rotulos.length >= 2 && rotulos.every(rotuloValido);
}

export const esquemaDoNome = z
  .string()
  .refine(nomeValido, { error: "Informe um nome de 1 a 120 caracteres, sem quebra de linha nem endereço de internet." })
  .transform((nome) => nome.trim());

export const esquemaDoEmail = z
  .string()
  .refine(emailAsciiValido, { error: "Informe um e-mail válido, só com letras, números e os sinais . _ % + -." })
  .transform((email) => email.trim().toLowerCase());

export const esquemaDoPapel = z.enum(["admin", "editor"], { error: "Use admin ou editor." });

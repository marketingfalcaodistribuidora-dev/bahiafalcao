// CSRF e Origin (spec 002, T007; RN21; CA3.6), sem pacote.
// - Rotas PÚBLICAS de escrita (login, logout, esqueci, redefinir, aceitar convite, confirmar troca):
//   só a `Origin`. O login não tem sessão, então não há o que amarrar a um token.
// - Rotas AUTENTICADAS de escrita: a `Origin` E o token `x-csrf-token` = HMAC(subchave csrf, id da
//   sessão), comparado em tempo constante. Como é derivado, pode ser devolvido a qualquer momento
//   (`GET /minha-conta`) sem guardá-lo, e só vale para aquela sessão.
// - `Origin` ausente só passa se o `Referer`, lido como endereço (nunca `startsWith`), tiver
//   exatamente uma origem permitida. `null`, prefixo, sufixo, outro esquema ou outra porta: recusa.
// - A resposta é sempre a mesma (403 `csrf_invalido`) e não diz qual origem era a esperada.
// A ordem entre 401, 403 de papel e estes 403 (CA3.12) é montada no plugin `acesso` (T008).
import { createHmac, timingSafeEqual } from "node:crypto";
import { ErroCsrfInvalido } from "../shared/erros.js";

const METODOS_DE_ESCRITA = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export const ehMetodoDeEscrita = (metodo: string) => METODOS_DE_ESCRITA.has(metodo.toUpperCase());

/**
 * Do `SEGREDO_DA_APLICACAO` saem subchaves por uso, para uma chave nunca servir dois usos: uma para o
 * CSRF e outra para o identificador do e-mail desconhecido (bloqueio, CA7.3).
 */
export function derivarSubchaves(segredoEmBase64: string): { csrf: Buffer; email: Buffer } {
  const segredo = Buffer.from(segredoEmBase64, "base64");
  const derivar = (uso: string) => createHmac("sha256", segredo).update(uso).digest();
  return { csrf: derivar("csrf"), email: derivar("email") };
}

/** O token anti-CSRF de uma sessão: base64url do HMAC do id da sessão (43 caracteres). */
export function gerarTokenCsrf(chaveCsrf: Buffer, sessaoId: string): string {
  return createHmac("sha256", chaveCsrf).update(sessaoId).digest("base64url");
}

/** Confere o token enviado com o da sessão, em tempo constante. Qualquer defeito é só `false`. */
export function conferirTokenCsrf(chaveCsrf: Buffer, sessaoId: string, enviado: string | undefined): boolean {
  if (!enviado) return false;
  const esperado = Buffer.from(gerarTokenCsrf(chaveCsrf, sessaoId));
  const recebido = Buffer.from(enviado);
  // timingSafeEqual exige o mesmo tamanho; o tamanho do token não é segredo.
  return recebido.length === esperado.length && timingSafeEqual(recebido, esperado);
}

/** A origem (esquema, host e porta) de um endereço, ou null se não for um endereço. */
function origemDoEndereco(endereco: string): string | null {
  if (!URL.canParse(endereco)) return null;
  const { origin } = new URL(endereco);
  return origin === "null" ? null : origin;
}

/**
 * A requisição vem de uma origem permitida? A `Origin`, quando existe, tem de ser exatamente uma das
 * permitidas (e não se salva com um `Referer` bom). Sem `Origin`, vale o `Referer` lido como endereço.
 */
export function origemPermitida({
  origin,
  referer,
  permitidas,
}: {
  origin: string | undefined;
  referer: string | undefined;
  permitidas: readonly string[];
}): boolean {
  if (permitidas.length === 0) return false;
  if (origin !== undefined) return permitidas.includes(origin);
  if (!referer) return false;
  const origemDoReferer = origemDoEndereco(referer);
  return origemDoReferer !== null && permitidas.includes(origemDoReferer);
}

interface PedidoComCabecalhos {
  headers: Record<string, string | string[] | undefined>;
}

/** Um cabeçalho que só pode aparecer uma vez: repetido (lista) conta como ausente-e-suspeito. */
const umSoValor = (valor: string | string[] | undefined): string | undefined | null =>
  Array.isArray(valor) ? null : valor;

/** Lança 403 `csrf_invalido` se a `Origin` (ou, sem ela, o `Referer`) não for de uma origem permitida. */
export function conferirOrigem(pedido: PedidoComCabecalhos, permitidas: readonly string[]): void {
  const origin = umSoValor(pedido.headers["origin"]);
  const referer = umSoValor(pedido.headers["referer"]);
  if (origin === null || referer === null) throw new ErroCsrfInvalido();
  if (!origemPermitida({ origin, referer, permitidas })) throw new ErroCsrfInvalido();
}

/** Lança 403 `csrf_invalido` se o `x-csrf-token` não for o da sessão. */
export function conferirCsrfDaSessao(pedido: PedidoComCabecalhos, chaveCsrf: Buffer, sessaoId: string): void {
  const enviado = umSoValor(pedido.headers["x-csrf-token"]);
  if (!conferirTokenCsrf(chaveCsrf, sessaoId, enviado ?? undefined)) throw new ErroCsrfInvalido();
}

// Tokens de e-mail: convite, redefinição de senha e troca de e-mail (spec 002, T004; RN23;
// CA2.5, CA2.9, CA4.2, CA5.2, CA5.5, CA7.4). Aqui fica a regra; o SQL fica em `tokens.repositorio.ts`.
// - 256 bits aleatórios em base64url; o banco guarda só o SHA-256. Como o token é achado pelo hash de
//   um segredo de 256 bits, não há comparação parcial do segredo: não há ataque de tempo.
// - Uso único e atômico: um único UPDATE decide quem usa primeiro, só dentro do prazo e só para a
//   pessoa no estado certo (convidada para o convite; ativa para redefinir e trocar e-mail).
// - Reenviar invalida os anteriores do mesmo tipo MARCANDO `invalidado_em`, sem apagar: a contagem
//   de pedidos por hora (3 por hora no "esqueci a senha") lê `criado_em`.
// - Desativar invalida todos os links da pessoa; excluir apaga (com o e-mail novo, RN8 e RN9).
// Quem grava recebe uma TRANSAÇÃO (nunca o cliente global): o chamador trava a linha da pessoa antes
// (FOR NO KEY UPDATE, na ordem de travas do plano) e decide o que roda junto. Quem só lê aceita os dois.
import { createHash, randomBytes } from "node:crypto";
import type { Prisma, PrismaClient } from "../../generated/prisma/client.js";
import type { Situacao, TipoDeToken } from "../../generated/prisma/enums.js";
import { HORA_MS } from "../../shared/tempo.js";
import {
  acharValido,
  apagarDoUsuario,
  contarCriadosDesde,
  criarToken,
  invalidarPendentes,
  marcarComoUsado,
  type DonoDoLink,
} from "./tokens.repositorio.js";

type Cliente = PrismaClient | Prisma.TransactionClient;
type Transacao = Prisma.TransactionClient;

/** O token (de e-mail ou de sessão) tem sempre 256 bits em base64url: 43 caracteres. Qualquer outra coisa é lixo. */
export const FORMATO_DO_TOKEN = /^[A-Za-z0-9_-]{43}$/;

export const hashDoToken = (token: string) => createHash("sha256").update(token).digest("hex");

/** Um token novo (para mandar à pessoa) e o hash dele (para guardar). */
export function gerarToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: hashDoToken(token) };
}

/** A situação que a pessoa precisa ter para o link valer. */
const situacaoEsperada = (tipo: TipoDeToken): Situacao => (tipo === "convite" ? "convidado" : "ativo");

/**
 * Cria um link e invalida os pendentes do mesmo tipo da mesma pessoa, na mesma transação.
 * Devolve o token (a única vez em que ele existe fora da mão da pessoa). Não confere a situação da
 * pessoa: quem chama garante (convidada para o convite; ativa para redefinir e trocar e-mail).
 */
export async function emitirToken(
  tx: Transacao,
  {
    usuarioId,
    tipo,
    validadeMs,
    agora,
    emailNovo,
  }: {
    usuarioId: string;
    tipo: TipoDeToken;
    validadeMs: number;
    agora: Date;
    /** Só na troca de e-mail, já normalizado (minúsculas, sem espaços). */
    emailNovo?: string;
  },
): Promise<{ token: string }> {
  await invalidarPendentes(tx, { usuarioId, tipos: [tipo], agora });
  const { token, hash } = gerarToken();
  await criarToken(tx, {
    usuarioId,
    tipo,
    hash,
    criadoEm: agora,
    expiraEm: new Date(agora.getTime() + validadeMs),
    ...(emailNovo !== undefined && { emailNovo }),
  });
  return { token };
}

/**
 * Usa o link, uma vez só: devolve a pessoa (e o e-mail novo, na troca) ou null se o link não vale
 * (inexistente, de outro tipo, vencido, usado, invalidado, ou pessoa no estado errado). A resposta
 * é a mesma para todos esses casos (CA2.5). Vale até o último instante antes de `expira_em`.
 */
export function consumirToken(
  tx: Transacao,
  { token, tipo, agora }: { token: string; tipo: TipoDeToken; agora: Date },
): Promise<{ usuarioId: string; emailNovo: string | null } | null> {
  return marcarComoUsado(tx, { hash: hashDoToken(token), tipo, situacao: situacaoEsperada(tipo), agora });
}

/**
 * A consulta barata que vem ANTES de calcular qualquer hash (CA5.9): o link vale e de quem é (com o nome, o
 * e-mail, o papel e a data de criação da pessoa, numa consulta só)? Não gasta o link. Link falso não custa um hash
 * de 100 ms.
 */
export function consultarLink(
  cliente: Cliente,
  { token, tipo, agora }: { token: string; tipo: TipoDeToken; agora: Date },
): Promise<DonoDoLink | null> {
  return acharValido(cliente, { hash: hashDoToken(token), tipo, situacao: situacaoEsperada(tipo), agora });
}

/** Quantos links desse tipo a pessoa pediu na última hora, mesmo os já invalidados (CA5.2). */
export function contarPedidosNaUltimaHora(
  cliente: Cliente,
  { usuarioId, tipo, agora }: { usuarioId: string; tipo: TipoDeToken; agora: Date },
): Promise<number> {
  return contarCriadosDesde(cliente, { usuarioId, tipo, desde: new Date(agora.getTime() - HORA_MS) });
}

/** Invalida os links pendentes da pessoa (todos, ou só dos tipos pedidos). */
export function invalidarTokensDoUsuario(
  tx: Transacao,
  { usuarioId, agora, tipos }: { usuarioId: string; agora: Date; tipos?: TipoDeToken[] },
): Promise<void> {
  return invalidarPendentes(tx, { usuarioId, agora, ...(tipos && { tipos }) });
}

/** Apaga todos os links da pessoa, com o e-mail novo (exclusão, LGPD). */
export function apagarTokensDoUsuario(tx: Transacao, usuarioId: string): Promise<void> {
  return apagarDoUsuario(tx, usuarioId);
}

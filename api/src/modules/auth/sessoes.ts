// Sessões (spec 002, T006; RN16, RN17, RN18; CA1.4, CA1.14, CA3.4, CA7.5, CA7.6).
// - Token opaco de 256 bits no cookie `__Host-sessao`; o banco guarda só o SHA-256. Revogar = apagar a linha.
// - `expira_em = min(agora + janela, limite_em)`: 8 h sem uso (30 dias no "Manter conectado"), com
//   teto de 90 dias desde o login que renovar nunca ultrapassa.
// - O "último uso" e a renovação são escritos no máximo uma vez por minuto por sessão (o mapa em
//   memória é só uma economia: perdê-lo num reinício custa uma escrita a mais). Por isso a validade
//   real pode ficar até 1 minuto menor que a "ideal"; nunca maior.
// - Navegador e sistema vêm de uma lista fechada; o texto bruto do cabeçalho nunca é guardado.
import type { Prisma, PrismaClient } from "../../generated/prisma/client.js";
import {
  apagarDaPessoa,
  apagarOutras,
  apagarTodasDaPessoa,
  atualizarUso,
  inserirSessao,
  listarVivas,
} from "./sessoes.repositorio.js";
import { gerarToken } from "./tokens.js";

type Cliente = PrismaClient | Prisma.TransactionClient;
type Transacao = Prisma.TransactionClient;

export interface ConfiguracaoDeSessao {
  inatividadeMin: number;
  lembrarDias: number;
  tetoDias: number;
}

const MINUTO_MS = 60 * 1000;
const DIA_MS = 24 * 60 * MINUTO_MS;

export const NOME_DO_COOKIE = "__Host-sessao";

/**
 * A validade de uma sessão no instante `agora`. Sem `limiteEm` (login), o teto nasce agora; com ele
 * (renovação), o mesmo teto vale e `expira_em` nunca passa dele.
 */
export function calcularValidade({
  agora,
  lembrar,
  configuracao,
  limiteEm,
}: {
  agora: Date;
  lembrar: boolean;
  configuracao: ConfiguracaoDeSessao;
  limiteEm?: Date;
}): { expiraEm: Date; limiteEm: Date } {
  const janelaMs = lembrar ? configuracao.lembrarDias * DIA_MS : configuracao.inatividadeMin * MINUTO_MS;
  const teto = limiteEm ?? new Date(agora.getTime() + configuracao.tetoDias * DIA_MS);
  const expiraEm = new Date(Math.min(agora.getTime() + janelaMs, teto.getTime()));
  return { expiraEm, limiteEm: teto };
}

export interface OpcoesDoCookie {
  httpOnly: true;
  secure: true;
  sameSite: "lax";
  path: "/";
  maxAge?: number;
}

/**
 * Atributos do cookie (CA7.6). `__Host-` exige Secure, Path=/ e nenhum Domain. Sem "Manter conectado"
 * é cookie de sessão (some ao fechar o navegador); com ele, o Max-Age é o tempo que resta.
 */
export function opcoesDoCookie({
  lembrar,
  expiraEm,
  agora,
}: {
  lembrar: boolean;
  expiraEm: Date;
  agora: Date;
}): OpcoesDoCookie {
  const base = { httpOnly: true, secure: true, sameSite: "lax", path: "/" } as const;
  if (!lembrar) return base;
  return { ...base, maxAge: Math.max(0, Math.ceil((expiraEm.getTime() - agora.getTime()) / 1000)) };
}

/** Os mesmos atributos (senão o navegador não acha o cookie) com validade zero. */
export function opcoesParaApagarOCookie(): OpcoesDoCookie {
  return { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 0 };
}

export interface Aparelho {
  navegador: "Chrome" | "Edge" | "Firefox" | "Opera" | "Safari" | "Outro";
  sistema: "Windows" | "macOS" | "iOS" | "Android" | "Linux" | "Outro";
}

const LIMITE_DO_USER_AGENT = 512;

/** Navegador e sistema de uma lista fechada. A ordem importa: Edge e Opera também dizem Chrome e Safari. */
export function lerAparelho(userAgent: string | undefined): Aparelho {
  const texto = (userAgent ?? "").slice(0, LIMITE_DO_USER_AGENT);
  let navegador: Aparelho["navegador"] = "Outro";
  if (/Edg(e|A|iOS)?\//.test(texto)) navegador = "Edge";
  else if (/OPR\/|Opera/.test(texto)) navegador = "Opera";
  else if (/Firefox\/|FxiOS\//.test(texto)) navegador = "Firefox";
  else if (/Chrome\/|CriOS\//.test(texto)) navegador = "Chrome";
  else if (texto.includes("Safari/")) navegador = "Safari";

  let sistema: Aparelho["sistema"] = "Outro";
  if (/iPhone|iPad|iPod/.test(texto)) sistema = "iOS";
  else if (texto.includes("Android")) sistema = "Android";
  else if (texto.includes("Windows")) sistema = "Windows";
  else if (/Macintosh|Mac OS X/.test(texto)) sistema = "macOS";
  else if (/Linux|X11/.test(texto)) sistema = "Linux";
  return { navegador, sistema };
}

/**
 * Lembra, em memória, quando cada sessão foi escrita pela última vez, para gravar o "último uso" no
 * máximo uma vez por intervalo. Tem tamanho máximo (esquece as mais antigas) e aceita relógio que recua.
 */
export class RegistroDeUsoDaSessao {
  private readonly ultimas = new Map<string, number>();
  private readonly intervaloMs: number;
  private readonly maximo: number;

  constructor({ intervaloMs = MINUTO_MS, maximo = 10_000 }: { intervaloMs?: number; maximo?: number } = {}) {
    this.intervaloMs = intervaloMs;
    this.maximo = maximo;
  }

  get tamanho(): number {
    return this.ultimas.size;
  }

  /** `true` se já passou o intervalo desde a última escrita (e então marca esta como a última). */
  deveGravar(sessaoId: string, agora: Date): boolean {
    const instante = agora.getTime();
    const ultima = this.ultimas.get(sessaoId);
    if (ultima !== undefined && instante >= ultima && instante - ultima < this.intervaloMs) return false;
    this.ultimas.delete(sessaoId);
    this.ultimas.set(sessaoId, instante);
    for (const maisAntiga of this.ultimas.keys()) {
      if (this.ultimas.size <= this.maximo) break;
      this.ultimas.delete(maisAntiga);
    }
    return true;
  }

  esquecer(sessaoId: string): void {
    this.ultimas.delete(sessaoId);
  }
}

/** Cria a sessão. Sempre token novo: nunca se reaproveita o que o cliente mandou (CA7.5). */
export async function criarSessao(
  tx: Transacao,
  {
    usuarioId,
    lembrar,
    userAgent,
    ip,
    agora,
    configuracao,
  }: {
    usuarioId: string;
    lembrar: boolean;
    userAgent: string | undefined;
    ip: string | undefined;
    agora: Date;
    configuracao: ConfiguracaoDeSessao;
  },
): Promise<{ token: string; sessao: { id: string; lembrar: boolean; expiraEm: Date; limiteEm: Date } }> {
  const { token, hash } = gerarToken();
  const { expiraEm, limiteEm } = calcularValidade({ agora, lembrar, configuracao });
  const { navegador, sistema } = lerAparelho(userAgent);
  const { id } = await inserirSessao(tx, {
    usuarioId,
    tokenHash: hash,
    criadaEm: agora,
    expiraEm,
    limiteEm,
    lembrar,
    navegador,
    sistema,
    ip: ip ?? null,
  });
  return { token, sessao: { id, lembrar, expiraEm, limiteEm } };
}

/**
 * Renova a validade e grava o "último uso", no máximo uma vez por minuto por sessão. Nunca lança (é
 * chamada sem esperar, dentro da requisição): se a escrita falha, avisa só o nome do erro e libera a
 * próxima tentativa.
 */
export async function tocarSessao(
  cliente: Cliente,
  registro: RegistroDeUsoDaSessao,
  {
    sessao,
    agora,
    configuracao,
    aoFalhar,
    aoRenovar,
  }: {
    sessao: { id: string; lembrar: boolean; limiteEm: Date };
    agora: Date;
    configuracao: ConfiguracaoDeSessao;
    aoFalhar?: (falha: { nome: string }) => void;
    /** Chamado na hora (antes da escrita terminar) com a nova validade, quando decide renovar. */
    aoRenovar?: (expiraEm: Date) => void;
  },
): Promise<void> {
  if (!registro.deveGravar(sessao.id, agora)) return;
  const { expiraEm } = calcularValidade({
    agora,
    lembrar: sessao.lembrar,
    configuracao,
    limiteEm: sessao.limiteEm,
  });
  // ATENÇÃO: `aoRenovar` precisa ficar ANTES de qualquer `await`. O chamador lê a renovação de forma síncrona
  // para reemitir o cookie; com um `await` antes, o cookie do "Manter conectado" deixaria de ser renovado.
  aoRenovar?.(expiraEm);
  try {
    await atualizarUso(cliente, { id: sessao.id, ultimoUso: agora, expiraEm });
  } catch (erro) {
    registro.esquecer(sessao.id);
    try {
      aoFalhar?.({ nome: erro instanceof Error ? erro.name : "Erro" });
    } catch {
      // o log não pode derrubar a requisição
    }
  }
}

/** Revoga uma sessão da própria pessoa. `false` se não existia ou era de outra pessoa. */
export async function revogarSessao(
  cliente: Cliente,
  dados: { usuarioId: string; sessaoId: string },
): Promise<boolean> {
  return (await apagarDaPessoa(cliente, dados)) > 0;
}

/** "Sair de todos os outros": apaga as sessões da pessoa menos a atual. Devolve quantas saíram. */
export function revogarOutrasSessoes(cliente: Cliente, dados: { usuarioId: string; exceto: string }): Promise<number> {
  return apagarOutras(cliente, dados);
}

/** Troca de senha, desativação, exclusão: apaga todas as sessões da pessoa. */
export function revogarTodasAsSessoes(tx: Transacao, usuarioId: string): Promise<number> {
  return apagarTodasDaPessoa(tx, usuarioId);
}

export interface SessaoListada {
  id: string;
  navegador: string;
  sistema: string;
  ultimoUso: Date;
  atual: boolean;
}

/** Aparelhos: só as sessões vivas da própria pessoa, sem hash, token nem IP (RN17, RN26). */
export async function listarSessoes(
  cliente: Cliente,
  { usuarioId, atualId, agora }: { usuarioId: string; atualId: string; agora: Date },
): Promise<SessaoListada[]> {
  const linhas = await listarVivas(cliente, { usuarioId, agora });
  return linhas.map((linha) => ({
    id: linha.id,
    navegador: linha.navegador ?? "Outro",
    sistema: linha.sistema ?? "Outro",
    ultimoUso: linha.ultimoUso,
    atual: linha.id === atualId,
  }));
}

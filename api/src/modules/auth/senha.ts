// Senhas (spec 002, T003; RN13; CA2.1, CA5.4, CA7.1).
// - Regras: mínimo configurável (padrão 8), letra e número, diferente do e-mail, fora da lista de
//   senhas comuns e no máximo 128 caracteres (o limite vale ANTES de qualquer processamento caro).
//   Senha e lista são comparadas em minúsculas e com o Unicode normalizado (NFKC).
// - Hash: Argon2id do próprio Node (crypto.argon2), sem pacote nem binário de terceiros, no
//   formato PHC. Parâmetros: 64 MiB, 3 passes, 1 thread (~105 ms medido em 24/11/2026), acima do
//   mínimo do OWASP (19 MiB, 2 passes, 1 thread). Roda no pool de threads, fora do laço de eventos.
// - Nunca se calcula hash com uma conexão do banco aberta, e o trabalho passa pela FilaDeHash.
import { argon2, randomBytes, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import senhasComuns from "./senhas-comuns.json" with { type: "json" };

export const LIMITE_DA_SENHA = 128;

export interface ParametrosDoHash {
  /** Memória em KiB. */
  memoria: number;
  passes: number;
  paralelismo: number;
}

export const PARAMETROS_ATUAIS: ParametrosDoHash = { memoria: 65_536, passes: 3, paralelismo: 1 };

const TAMANHO_DO_SAL = 16;
const TAMANHO_DO_HASH = 32;
// Um hash guardado com parâmetros absurdos não pode virar uma arma contra o servidor.
// O dobro da memória e do tempo atuais: com 2 hashes ao mesmo tempo, o pico fica em 256 MiB.
const LIMITES_ACEITOS = { memoria: 131_072, passes: 6, paralelismo: 4 };

const COMUNS = new Set<string>(senhasComuns);
const calcular = promisify(argon2);

/** Unicode normalizado (NFKC): a forma larga e a comum de um caractere são a mesma senha. */
export const normalizarSenha = (senha: string) => senha.normalize("NFKC");

/**
 * Diz qual regra a senha quebra (texto para a pessoa, nunca com a senha dentro), ou null se estiver
 * tudo certo. A ordem é a das mensagens da tela: tamanho, letra, número, e-mail, lista.
 */
export function problemaDaSenha(senha: string, { email, minimo }: { email: string; minimo: number }): string | null {
  // O tamanho máximo vem primeiro e sobre o texto bruto: nada de normalizar uma entrada gigante.
  if (senha.length > LIMITE_DA_SENHA) return `Use no máximo ${String(LIMITE_DA_SENHA)} caracteres.`;
  const normal = normalizarSenha(senha);
  if (normal.length < minimo) return `Use pelo menos ${String(minimo)} caracteres.`;
  if (!/\p{L}/u.test(normal)) return "Inclua pelo menos uma letra.";
  if (!/\p{Nd}/u.test(normal)) return "Inclua pelo menos um número.";
  const minuscula = normal.toLowerCase();
  if (minuscula === normalizarSenha(email).toLowerCase()) return "A senha não pode ser igual ao e-mail.";
  if (COMUNS.has(minuscula)) return "Essa senha é muito comum. Escolha outra.";
  return null;
}

const semPreenchimento = (bytes: Buffer) => bytes.toString("base64").replace(/=+$/, "");

async function calcularHash(senha: string, sal: Buffer, parametros: ParametrosDoHash, tamanho: number) {
  return calcular("argon2id", {
    message: Buffer.from(normalizarSenha(senha), "utf8"),
    nonce: sal,
    parallelism: parametros.paralelismo,
    tagLength: tamanho,
    memory: parametros.memoria,
    passes: parametros.passes,
  });
}

/** O hash da senha no formato PHC ($argon2id$v=19$m=…,t=…,p=…$sal$hash), com sal próprio. */
export async function gerarHash(senha: string, parametros: ParametrosDoHash = PARAMETROS_ATUAIS): Promise<string> {
  const sal = randomBytes(TAMANHO_DO_SAL);
  const hash = await calcularHash(senha, sal, parametros, TAMANHO_DO_HASH);
  const { memoria, passes, paralelismo } = parametros;
  return `$argon2id$v=19$m=${String(memoria)},t=${String(passes)},p=${String(paralelismo)}$${semPreenchimento(sal)}$${semPreenchimento(hash)}`;
}

interface HashLido {
  parametros: ParametrosDoHash;
  sal: Buffer;
  hash: Buffer;
}

const FORMATO_PHC = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/;

/** Lê um hash PHC; null se não for um Argon2id que a API aceita. */
function lerHash(phc: string): HashLido | null {
  const partes = FORMATO_PHC.exec(phc);
  if (!partes) return null;
  const [, memoria, passes, paralelismo, sal, hash] = partes;
  const parametros = { memoria: Number(memoria), passes: Number(passes), paralelismo: Number(paralelismo) };
  const dentroDosLimites =
    parametros.memoria >= 8 * parametros.paralelismo &&
    parametros.memoria <= LIMITES_ACEITOS.memoria &&
    parametros.passes >= 1 &&
    parametros.passes <= LIMITES_ACEITOS.passes &&
    parametros.paralelismo >= 1 &&
    parametros.paralelismo <= LIMITES_ACEITOS.paralelismo;
  const bytesDoSal = Buffer.from(sal ?? "", "base64");
  const bytesDoHash = Buffer.from(hash ?? "", "base64");
  if (!dentroDosLimites || bytesDoSal.length < 8 || bytesDoHash.length < 16 || bytesDoHash.length > 64) return null;
  return { parametros, sal: bytesDoSal, hash: bytesDoHash };
}

/** Confere a senha com o hash guardado (tempo constante). Hash malformado: false, sem erro. */
export async function verificarHash(senha: string, guardado: string): Promise<boolean> {
  const lido = lerHash(guardado);
  if (!lido) return false;
  const calculado = await calcularHash(senha, lido.sal, lido.parametros, lido.hash.length);
  return timingSafeEqual(calculado, lido.hash);
}

/** O hash guardado usa parâmetros diferentes dos atuais? Então se refaz o hash no próximo login. */
export function precisaDeNovoHash(guardado: string): boolean {
  const lido = lerHash(guardado);
  if (!lido) return true;
  const { memoria, passes, paralelismo } = lido.parametros;
  return (
    memoria !== PARAMETROS_ATUAIS.memoria ||
    passes !== PARAMETROS_ATUAIS.passes ||
    paralelismo !== PARAMETROS_ATUAIS.paralelismo
  );
}

/**
 * Um hash de uma senha que ninguém conhece, com os parâmetros atuais. O login de e-mail que não existe
 * (ou sem hash válido) confere a senha contra ele, para gastar o mesmo tempo do caso real (RN24).
 * Criado na subida do servidor, então já nasce com os parâmetros certos.
 */
export function criarHashFalso(): Promise<string> {
  return gerarHash(randomBytes(24).toString("hex"));
}

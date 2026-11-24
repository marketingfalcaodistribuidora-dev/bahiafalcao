// Lista de senhas comuns (spec 002, T003; RN13, CA2.1): da lista pública bruta, ficam só as entradas
// que passariam nas outras regras de senha (8 a 128 caracteres, com letra e número), em minúsculas
// e com o Unicode normalizado (NFKC), sem repetição e em ordem. Função pura; o comando
// gerar-senhas-comuns.ts só lê e grava o arquivo.

const MINIMO = 8;
const MAXIMO = 128;

const porCodigo = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function filtrarSenhasComuns(linhas: string[]): string[] {
  const resultado = new Set<string>();
  for (const linha of linhas) {
    const senha = linha.trim().normalize("NFKC").toLowerCase();
    const tamanhoCerto = senha.length >= MINIMO && senha.length <= MAXIMO;
    if (tamanhoCerto && /\p{L}/u.test(senha) && /\p{Nd}/u.test(senha)) resultado.add(senha);
  }
  return [...resultado].sort(porCodigo);
}

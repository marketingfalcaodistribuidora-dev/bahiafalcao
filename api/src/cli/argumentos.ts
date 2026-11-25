// Leitor dos argumentos dos comandos de instalação (spec 002, T013): `--nome valor` ou `--nome=valor`, só os
// nomes permitidos, cada um uma vez, sempre com valor. Os dados do primeiro Administrador (nome e e-mail)
// vêm SÓ daqui, na hora da instalação: ficam fora do repositório (que é público) e de variável de ambiente.
// A mensagem de erro nunca repete o valor recebido (pode ser um e-mail).
export class ErroDeArgumentos extends Error {
  override readonly name = "ErroDeArgumentos";
}

export function lerArgumentos(argv: readonly string[], permitidos: readonly string[]): Record<string, string> {
  const lidos = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const atual = argv.at(i) ?? "";
    if (!atual.startsWith("--")) throw new ErroDeArgumentos("Use --nome valor ou --nome=valor para cada dado.");
    const igual = atual.indexOf("=");
    const nome = igual === -1 ? atual.slice(2) : atual.slice(2, igual);
    if (!permitidos.includes(nome)) {
      throw new ErroDeArgumentos(
        `Argumento desconhecido. Os aceitos são: ${permitidos.map((p) => `--${p}`).join(", ")}.`,
      );
    }
    if (lidos.has(nome)) throw new ErroDeArgumentos(`O argumento --${nome} apareceu mais de uma vez.`);
    let valor: string | undefined;
    if (igual === -1) {
      valor = argv.at(i + 1);
      if (valor !== undefined && !valor.startsWith("--")) i += 1;
      else valor = undefined;
    } else {
      valor = atual.slice(igual + 1);
    }
    if (!valor) throw new ErroDeArgumentos(`Faltou o valor de --${nome}.`);
    lidos.set(nome, valor);
  }
  return Object.fromEntries(lidos);
}

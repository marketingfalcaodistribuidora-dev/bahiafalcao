// Leitor dos argumentos dos comandos de instalação (spec 002, T013): `--nome valor` e `--nome=valor`, só os
// nomes permitidos, cada um uma vez, e valor sempre presente. Nada de ler e-mail de variável de ambiente.
import { describe, expect, it } from "vitest";
import { ErroDeArgumentos, lerArgumentos } from "../../../src/cli/argumentos.js";

describe("lerArgumentos", () => {
  it("lê `--nome valor` e `--nome=valor`", () => {
    expect(lerArgumentos(["--nome", "Maria da Silva", "--email=maria@exemplo.com"], ["nome", "email"])).toEqual({
      nome: "Maria da Silva",
      email: "maria@exemplo.com",
    });
  });

  it("o valor pode ter sinal de igual", () => {
    expect(lerArgumentos(["--nome=a=b"], ["nome"])).toEqual({ nome: "a=b" });
  });

  it.each([
    ["argumento desconhecido", ["--outro", "x"]],
    ["valor ausente no fim", ["--nome"]],
    ["valor ausente antes de outro argumento", ["--nome", "--email", "a@b.com"]],
    ["argumento repetido", ["--nome", "A", "--nome", "B"]],
    ["texto solto, sem o nome do argumento", ["Maria"]],
    ["valor vazio", ["--nome="]],
  ])("recusa %s", (_caso, argv) => {
    expect(() => lerArgumentos(argv, ["nome", "email"])).toThrow(ErroDeArgumentos);
  });

  it("devolve só o que veio (a ausência de um obrigatório é do comando)", () => {
    expect(lerArgumentos([], ["nome", "email"])).toEqual({});
  });

  it("a mensagem de erro não repete o valor recebido (pode ser um e-mail)", () => {
    try {
      lerArgumentos(["--email=segredo@exemplo.com", "--email=outro@exemplo.com"], ["email"]);
      expect.unreachable();
    } catch (erro) {
      expect((erro as Error).message).not.toContain("segredo@exemplo.com");
    }
  });
});

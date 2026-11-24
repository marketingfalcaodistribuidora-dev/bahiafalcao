// Gerador da lista de senhas comuns (spec 002, T003; CA2.1): da lista pública bruta, ficam só as
// entradas que passariam nas outras regras (8 a 128 caracteres, com letra e número), em minúsculas e
// Unicode normalizado (NFKC), sem repetição, em ordem. Função pura; o comando só lê e grava arquivo.
import { describe, expect, it } from "vitest";
import { filtrarSenhasComuns } from "../../../scripts/senhas-comuns.js";

describe("filtrarSenhasComuns", () => {
  it("fica só com as que têm 8 caracteres ou mais, letra e número", () => {
    const bruta = ["123456", "password", "12345678", "abc123", "password1", "qwerty123"];

    expect(filtrarSenhasComuns(bruta)).toEqual(["password1", "qwerty123"]);
  });

  it("põe em minúsculas, normaliza o Unicode e tira as repetidas", () => {
    const bruta = ["Password1", "PASSWORD1", "ｐａｓｓｗｏｒｄ１", "password1"];

    expect(filtrarSenhasComuns(bruta)).toEqual(["password1"]);
  });

  it("devolve em ordem alfabética, ignora linhas vazias e espaços nas pontas", () => {
    const bruta = ["", "  zebra1234 ", "abelha1234", "\r", "mel12345"];

    expect(filtrarSenhasComuns(bruta)).toEqual(["abelha1234", "mel12345", "zebra1234"]);
  });

  it("descarta o que passa de 128 caracteres", () => {
    const bruta = [`a1${"x".repeat(127)}`, "a1".repeat(64)];

    expect(filtrarSenhasComuns(bruta)).toEqual(["a1".repeat(64)]);
  });
});

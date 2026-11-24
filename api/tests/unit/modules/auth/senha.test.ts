// Senhas (spec 002, T003; RN13; CA2.1, CA5.4, CA7.1): regras com mensagem por regra, hash Argon2id
// no formato PHC (64 MiB, 3 passes, 1 thread), verificação, novo hash quando os parâmetros mudam
// e o hash falso (mesmos parâmetros) que iguala o tempo do login de e-mail inexistente.
import { beforeAll, describe, expect, it } from "vitest";
import {
  criarHashFalso,
  gerarHash,
  LIMITE_DA_SENHA,
  PARAMETROS_ATUAIS,
  precisaDeNovoHash,
  problemaDaSenha,
  verificarHash,
} from "../../../../src/modules/auth/senha.js";

const EMAIL = "ana12345@exemplo.com";
const regras = (senha: string, minimo = 8) => problemaDaSenha(senha, { email: EMAIL, minimo });

describe("problemaDaSenha (CA2.1)", () => {
  it.each([
    ["curta demais", "Ab1xyz", "Use pelo menos 8 caracteres."],
    ["sem número", "abcdefgh", "Inclua pelo menos um número."],
    ["sem letra", "12345678", "Inclua pelo menos uma letra."],
    ["igual ao e-mail", EMAIL, "A senha não pode ser igual ao e-mail."],
    [
      "igual ao e-mail, com outras maiúsculas e formas Unicode",
      "ＡＮＡ12345@EXEMPLO.COM",
      "A senha não pode ser igual ao e-mail.",
    ],
    ["comum", "password1", "Essa senha é muito comum. Escolha outra."],
    ["comum, com maiúsculas", "PassWord1", "Essa senha é muito comum. Escolha outra."],
    ["comum, em formas Unicode", "ｐａｓｓｗｏｒｄ１", "Essa senha é muito comum. Escolha outra."],
    ["longa demais", `a1${"x".repeat(LIMITE_DA_SENHA)}`, `Use no máximo ${String(LIMITE_DA_SENHA)} caracteres.`],
  ])("recusa a senha %s, dizendo qual regra falhou", (_caso, senha, mensagem) => {
    expect(regras(senha)).toBe(mensagem);
  });

  it("aceita uma senha que cumpre todas as regras, inclusive a de exatamente 128 caracteres", () => {
    expect(regras("Cavalo-Azul-7Lua")).toBeNull();
    expect(regras("a1".repeat(LIMITE_DA_SENHA / 2))).toBeNull();
  });

  it("usa o mínimo configurado", () => {
    expect(regras("Abcdef123", 12)).toBe("Use pelo menos 12 caracteres.");
    expect(regras("Zebra-Verde-91", 12)).toBeNull();
  });

  it("nunca repete a senha na mensagem", () => {
    const senha = "password1";

    expect(regras(senha)).not.toContain(senha);
  });
});

describe("hash Argon2id", () => {
  let hash: string;

  beforeAll(async () => {
    hash = await gerarHash("Cavalo-Azul-7Lua");
  });

  it("sai no formato PHC com 64 MiB, 3 passes e 1 thread, com sal próprio", async () => {
    expect(hash).toMatch(/^\$argon2id\$v=19\$m=65536,t=3,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/);
    expect(await gerarHash("Cavalo-Azul-7Lua")).not.toBe(hash);
  });

  it("confere a senha certa e recusa a errada", async () => {
    expect(await verificarHash("Cavalo-Azul-7Lua", hash)).toBe(true);
    expect(await verificarHash("Cavalo-Azul-7Lub", hash)).toBe(false);
  });

  it("trata a senha em Unicode normalizado (NFKC): a forma larga e a comum são a mesma senha", async () => {
    const larga = await gerarHash("ｃａｖａｌｏ７Ｌｕａ");

    expect(await verificarHash("cavalo7Lua", larga)).toBe(true);
  });

  it.each([
    ["vazio", ""],
    ["texto qualquer", "não é um hash"],
    [
      "outro algoritmo",
      "$argon2i$v=19$m=65536,t=3,p=1$c2FsdGVzYWx0c2FsdHNhbHQ$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaGhhc2g",
    ],
    [
      "parâmetros absurdos de memória",
      "$argon2id$v=19$m=99999999,t=3,p=1$c2FsdGVzYWx0c2FsdHNhbHQ$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaGhhc2g",
    ],
  ])("recusa, sem lançar erro, um hash guardado %s", async (_caso, guardado) => {
    expect(await verificarHash("Cavalo-Azul-7Lua", guardado)).toBe(false);
  });

  it("um hash feito com parâmetros antigos ainda confere, e pede um novo hash", async () => {
    const antigo = await gerarHash("Cavalo-Azul-7Lua", { memoria: 19_456, passes: 2, paralelismo: 1 });

    expect(await verificarHash("Cavalo-Azul-7Lua", antigo)).toBe(true);
    expect(precisaDeNovoHash(antigo)).toBe(true);
    expect(precisaDeNovoHash(hash)).toBe(false);
  });

  it("um hash guardado com memória acima do teto (128 MiB) é recusado, e pede um novo hash", async () => {
    const pesado = await gerarHash("Cavalo-Azul-7Lua", { memoria: 200_000, passes: 1, paralelismo: 1 });

    expect(await verificarHash("Cavalo-Azul-7Lua", pesado)).toBe(false);
    expect(precisaDeNovoHash(pesado)).toBe(true);
  });

  it("um hash guardado com passes demais é recusado", async () => {
    const demorado = await gerarHash("Cavalo-Azul-7Lua", { memoria: 8, passes: 7, paralelismo: 1 });

    expect(await verificarHash("Cavalo-Azul-7Lua", demorado)).toBe(false);
  });

  it("um hash guardado malformado pede um novo hash", () => {
    expect(precisaDeNovoHash("não é um hash")).toBe(true);
  });

  it("o hash falso tem os mesmos parâmetros do hash de verdade e nunca confere", async () => {
    const falso = await criarHashFalso();

    expect(falso).toContain(
      `m=${String(PARAMETROS_ATUAIS.memoria)},t=${String(PARAMETROS_ATUAIS.passes)},p=${String(PARAMETROS_ATUAIS.paralelismo)}`,
    );
    expect(precisaDeNovoHash(falso)).toBe(false);
    expect(await verificarHash("qualquer coisa", falso)).toBe(false);
  });
});

// Tokens (spec 002, T004; RN23; CA7.4): 256 bits aleatórios, e o que se guarda é só o hash.
import { describe, expect, it } from "vitest";
import { gerarToken, hashDoToken } from "../../../../src/modules/auth/tokens.js";

describe("gerarToken", () => {
  it("tem 256 bits (32 bytes) em base64url e um hash SHA-256 diferente dele", () => {
    const { token, hash } = gerarToken();

    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toBe(token);
  });

  it("o hash é o do próprio token, e é o que se acha no banco", () => {
    const { token, hash } = gerarToken();

    expect(hashDoToken(token)).toBe(hash);
  });

  it("nunca repete", () => {
    const tokens = new Set(Array.from({ length: 1_000 }, () => gerarToken().token));

    expect(tokens.size).toBe(1_000);
  });
});

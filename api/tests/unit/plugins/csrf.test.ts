// CSRF e Origin (spec 002, T007; RN21; CA3.6): rotas públicas de escrita conferem só a `Origin`;
// rotas autenticadas conferem a `Origin` E o token anti-CSRF, que é o HMAC do id da sessão com uma
// subchave do segredo (por isso se pode devolvê-lo a qualquer momento sem guardá-lo, e ele só vale
// para aquela sessão). A comparação é em tempo constante. A ordem entre 401, 403 de papel e estes
// 403 (CA3.12) é montada na T008, no plugin `acesso`.
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  conferirCsrfDaSessao,
  ehMetodoDeEscrita,
  conferirOrigem,
  conferirTokenCsrf,
  derivarSubchaves,
  gerarTokenCsrf,
  origemPermitida,
} from "../../../src/plugins/csrf.js";
import { ErroCsrfInvalido } from "../../../src/shared/erros.js";
import { appDeTeste } from "../app/apoio-app.js";

const PERMITIDAS = ["https://bahiafalcao.com.br", "http://localhost:3000"];
const SEGREDO = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1)).toString("base64");
const { csrf: chave } = derivarSubchaves(SEGREDO);

describe("origemPermitida (CA3.6)", () => {
  it.each(PERMITIDAS)("aceita a origem exata %s", (origin) => {
    expect(origemPermitida({ origin, referer: undefined, permitidas: PERMITIDAS })).toBe(true);
  });

  it.each([
    ["null (página isolada, arquivo local)", "null"],
    ["vazia", ""],
    ["fora da lista", "https://evil.example"],
    ["prefixo de uma permitida", "https://bahiafalcao.com"],
    ["sufixo de uma permitida", "https://evil-bahiafalcao.com.br"],
    ["a permitida dentro de um subdomínio do atacante", "https://bahiafalcao.com.br.evil.example"],
    ["subdomínio da permitida", "https://admin.bahiafalcao.com.br"],
    ["outro esquema", "http://bahiafalcao.com.br"],
    ["outra porta", "https://bahiafalcao.com.br:8443"],
    ["outra porta no localhost", "http://localhost:3001"],
    ["com caminho", "https://bahiafalcao.com.br/admin"],
    ["com barra no fim", "https://bahiafalcao.com.br/"],
    ["em maiúsculas", "HTTPS://BAHIAFALCAO.COM.BR"],
    ["com credenciais", "https://ana@bahiafalcao.com.br"],
    ["duas origens num só cabeçalho", "https://bahiafalcao.com.br, https://evil.example"],
  ])("recusa uma Origin %s", (_caso, origin) => {
    expect(origemPermitida({ origin, referer: undefined, permitidas: PERMITIDAS })).toBe(false);
  });

  it("uma Origin presente e errada não é salva por um Referer certo", () => {
    expect(
      origemPermitida({
        origin: "https://evil.example",
        referer: "https://bahiafalcao.com.br/admin/login",
        permitidas: PERMITIDAS,
      }),
    ).toBe(false);
  });

  it("sem Origin, vale o Referer lido como endereço: origem exata, qualquer caminho", () => {
    const referer = "https://bahiafalcao.com.br/admin/usuarios?pagina=2";

    expect(origemPermitida({ origin: undefined, referer, permitidas: PERMITIDAS })).toBe(true);
  });

  it.each([
    ["ausente", undefined],
    ["vazio", ""],
    ["que não é um endereço", "bahiafalcao.com.br"],
    ["de outra origem", "https://evil.example/https://bahiafalcao.com.br/"],
    ["que só COMEÇA com a origem permitida", "https://bahiafalcao.com.br.evil.example/"],
    ["com a origem permitida no lugar do usuário", "https://bahiafalcao.com.br@evil.example/"],
    ["com outra porta", "https://bahiafalcao.com.br:8443/admin"],
    ["com outro esquema", "http://bahiafalcao.com.br/admin"],
  ])("sem Origin, recusa um Referer %s", (_caso, referer) => {
    expect(origemPermitida({ origin: undefined, referer, permitidas: PERMITIDAS })).toBe(false);
  });

  it("sem nenhuma origem permitida configurada, recusa tudo (nada de 'aberto por falta de configuração')", () => {
    expect(origemPermitida({ origin: "https://bahiafalcao.com.br", referer: undefined, permitidas: [] })).toBe(false);
  });
});

describe("derivarSubchaves: uma chave não serve dois usos", () => {
  it("a do CSRF e a do e-mail são diferentes, de 32 bytes e sempre as mesmas para o mesmo segredo", () => {
    const a = derivarSubchaves(SEGREDO);
    const b = derivarSubchaves(SEGREDO);

    expect(a.csrf).toHaveLength(32);
    expect(a.email).toHaveLength(32);
    expect(a.csrf.equals(a.email)).toBe(false);
    expect(a.csrf.equals(b.csrf)).toBe(true);
  });

  it("trocar o segredo troca as subchaves (e derruba os tokens CSRF, que o front rebusca)", () => {
    const outro = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 40)).toString("base64");

    expect(derivarSubchaves(outro).csrf.equals(chave)).toBe(false);
  });

  it("a subchave não é o segredo em si", () => {
    expect(chave.equals(Buffer.from(SEGREDO, "base64"))).toBe(false);
  });
});

describe("token CSRF por sessão (CA3.6)", () => {
  it("é determinístico para a mesma sessão (pode ser devolvido a qualquer momento) e diferente entre sessões", () => {
    expect(gerarTokenCsrf(chave, "sessao-1")).toBe(gerarTokenCsrf(chave, "sessao-1"));
    expect(gerarTokenCsrf(chave, "sessao-1")).not.toBe(gerarTokenCsrf(chave, "sessao-2"));
  });

  it("é base64url curto, sem o id da sessão dentro", () => {
    const token = gerarTokenCsrf(chave, "sessao-1");

    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(token).not.toContain("sessao-1");
  });

  it("o token da própria sessão confere", () => {
    expect(conferirTokenCsrf(chave, "sessao-1", gerarTokenCsrf(chave, "sessao-1"))).toBe(true);
  });

  it("o token de OUTRA sessão não confere", () => {
    expect(conferirTokenCsrf(chave, "sessao-1", gerarTokenCsrf(chave, "sessao-2"))).toBe(false);
  });

  it("o token feito com outra chave (segredo trocado) não confere", () => {
    const outraChave = derivarSubchaves(Buffer.alloc(32, 9).toString("base64")).csrf;

    expect(conferirTokenCsrf(chave, "sessao-1", gerarTokenCsrf(outraChave, "sessao-1"))).toBe(false);
  });

  it.each([
    ["ausente", undefined],
    ["vazio", ""],
    ["curto demais", "abc"],
    ["longo demais", "a".repeat(500)],
    ["do tamanho certo, mas errado", "A".repeat(43)],
    ["com um caractere trocado", `${gerarTokenCsrf(chave, "sessao-1").slice(0, 42)}A`],
    ["com espaço no fim", `${gerarTokenCsrf(chave, "sessao-1")} `],
  ])("recusa um token %s, sem lançar erro", (_caso, enviado) => {
    expect(conferirTokenCsrf(chave, "sessao-1", enviado)).toBe(false);
  });
});

describe("ehMetodoDeEscrita", () => {
  it.each(["POST", "PUT", "PATCH", "DELETE", "post"])("%s escreve", (metodo) => {
    expect(ehMetodoDeEscrita(metodo)).toBe(true);
  });

  it.each(["GET", "HEAD", "OPTIONS"])("%s só lê", (metodo) => {
    expect(ehMetodoDeEscrita(metodo)).toBe(false);
  });
});

describe("conferirOrigem: lança 403 csrf_invalido sem dizer o motivo", () => {
  it("passa com a origem certa", () => {
    expect(() => {
      conferirOrigem({ headers: { origin: "https://bahiafalcao.com.br" } }, PERMITIDAS);
    }).not.toThrow();
  });

  it("passa com o Referer certo quando falta a Origin", () => {
    expect(() => {
      conferirOrigem({ headers: { referer: "https://bahiafalcao.com.br/admin" } }, PERMITIDAS);
    }).not.toThrow();
  });

  it("recusa, e a mensagem não revela qual origem era esperada", () => {
    let erro: unknown;
    try {
      conferirOrigem({ headers: { origin: "https://evil.example" } }, PERMITIDAS);
    } catch (e) {
      erro = e;
    }

    expect(erro).toBeInstanceOf(ErroCsrfInvalido);
    expect((erro as Error).message).not.toMatch(/bahiafalcao|localhost|evil/);
  });

  it("recusa um cabeçalho Origin repetido (chega como lista)", () => {
    expect(() => {
      conferirOrigem({ headers: { origin: ["https://bahiafalcao.com.br", "https://evil.example"] } }, PERMITIDAS);
    }).toThrow(ErroCsrfInvalido);
  });

  it("recusa sem Origin nem Referer", () => {
    expect(() => {
      conferirOrigem({ headers: {} }, PERMITIDAS);
    }).toThrow(ErroCsrfInvalido);
  });
});

describe("conferirCsrfDaSessao: o cabeçalho x-csrf-token", () => {
  it("passa com o token da própria sessão", () => {
    const headers = { "x-csrf-token": gerarTokenCsrf(chave, "sessao-1") };

    expect(() => {
      conferirCsrfDaSessao({ headers }, chave, "sessao-1");
    }).not.toThrow();
  });

  it.each([
    ["sem o cabeçalho", {}],
    ["com o token de outra sessão", { "x-csrf-token": gerarTokenCsrf(chave, "sessao-2") }],
    ["com um token qualquer", { "x-csrf-token": "qualquer-coisa" }],
    ["com o cabeçalho repetido", { "x-csrf-token": [gerarTokenCsrf(chave, "sessao-1"), "outro"] }],
  ])("recusa %s", (_caso, headers) => {
    expect(() => {
      conferirCsrfDaSessao({ headers }, chave, "sessao-1");
    }).toThrow(ErroCsrfInvalido);
  });
});

describe("o erro vira 403 csrf_invalido no formato único", () => {
  it("responde 403 com o código de máquina e uma mensagem para pessoas", async () => {
    const { app } = await appDeTeste();
    app.post(
      "/teste/csrf",
      { config: { acesso: "publico" }, schema: { response: { 200: z.object({ ok: z.boolean() }) } } },
      () => {
        throw new ErroCsrfInvalido();
      },
    );

    const resposta = await app.inject({ method: "POST", url: "/teste/csrf" });

    expect(resposta.statusCode).toBe(403);
    expect(resposta.json()).toEqual({
      erro: "csrf_invalido",
      mensagem: expect.stringMatching(/.+/) as string,
    });
    await app.close();
  });
});

// Log de segurança (spec 002, T009; RN27; CA7.9): um logger filho à parte (`canal: "seguranca"`), só
// com campos permitidos. O e-mail nunca aparece: no lugar dele vai um identificador derivado por HMAC
// (com uma subchave própria), que não se desfaz e não deixa testar um dicionário de e-mails.
import { Writable } from "node:stream";
import pino from "pino";
import { describe, expect, it } from "vitest";
import { criarLogDeSeguranca, identificadorDoEmail } from "../../../../src/modules/seguranca/seguranca.js";
import { derivarSubchaves } from "../../../../src/plugins/csrf.js";
import { mascarar } from "../../../../src/plugins/logs.js";

const SEGREDO = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1)).toString("base64");
const { email: chave } = derivarSubchaves(SEGREDO);

function loggerEmMemoria() {
  const linhas: string[] = [];
  const destino = new Writable({
    write(pedaco: Buffer, _codificacao, pronto) {
      linhas.push(pedaco.toString("utf8"));
      pronto();
    },
  });
  const logger = pino(
    { level: "info", formatters: { log: (objeto) => mascarar(objeto) as Record<string, unknown> } },
    destino,
  );
  return { logger, registros: () => linhas.map((linha) => JSON.parse(linha) as Record<string, unknown>) };
}

describe("identificadorDoEmail", () => {
  it("é estável para o mesmo e-mail e diferente entre e-mails", () => {
    expect(identificadorDoEmail(chave, "ana@exemplo.com")).toBe(identificadorDoEmail(chave, "ana@exemplo.com"));
    expect(identificadorDoEmail(chave, "ana@exemplo.com")).not.toBe(identificadorDoEmail(chave, "bia@exemplo.com"));
  });

  it("não contém o e-mail nem parte dele, e tem tamanho fixo", () => {
    const ident = identificadorDoEmail(chave, "ana@exemplo.com");

    expect(ident).toMatch(/^[0-9a-f]{32}$/);
    expect(ident).not.toContain("ana");
  });

  it("depende da chave: outro segredo, outro identificador", () => {
    const outra = derivarSubchaves(Buffer.alloc(32, 7).toString("base64")).email;

    expect(identificadorDoEmail(outra, "ana@exemplo.com")).not.toBe(identificadorDoEmail(chave, "ana@exemplo.com"));
  });
});

describe("criarLogDeSeguranca", () => {
  it("registra no canal 'seguranca', com o evento, o IP, a requisição e a pessoa", () => {
    const { logger, registros } = loggerEmMemoria();
    const log = criarLogDeSeguranca(logger);

    log.registrar("login_falhou", { ip: "203.0.113.7", requisicaoId: "r-1", usuarioId: "u-1", ident: "ab12" });

    expect(registros()).toEqual([
      expect.objectContaining({
        canal: "seguranca",
        evento: "login_falhou",
        ip: "203.0.113.7",
        requisicaoId: "r-1",
        usuarioId: "u-1",
        ident: "ab12",
      }),
    ]);
  });

  it("só passa os campos da lista permitida: o que mais vier é descartado", () => {
    const { logger, registros } = loggerEmMemoria();
    const log = criarLogDeSeguranca(logger);

    log.registrar("login_falhou", {
      ip: "203.0.113.7",
      // @ts-expect-error o tipo já barra; o teste confere que, mesmo burlado, nada vaza
      email: "ana@exemplo.com",
      senha: "Cavalo-Azul-7Lua",
      cookie: "__Host-sessao=abc",
    });

    const texto = JSON.stringify(registros());
    expect(texto).not.toContain("ana@exemplo.com");
    expect(texto).not.toContain("Cavalo");
    expect(texto).not.toContain("__Host-sessao");
  });

  it("os eventos de alerta saem em nível warn", () => {
    const { logger, registros } = loggerEmMemoria();
    const log = criarLogDeSeguranca(logger);

    log.registrar("conta_bloqueada", { ip: "203.0.113.7" });
    log.registrar("login_ok", { ip: "203.0.113.7" });
    log.registrar("limpeza_falhou");

    expect(registros().map((r) => r["level"])).toEqual([40, 30, 40]);
  });
});

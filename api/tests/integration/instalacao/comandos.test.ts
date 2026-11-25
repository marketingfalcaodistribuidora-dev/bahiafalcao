// Os comandos `criar-admin` e `recuperar-admin` de verdade, como processo, contra o PostgreSQL de teste e um
// falso Mailpit local (spec 002, T013; CA1.1, CA1.16, CA7.7; D26): o código de saída, a mensagem e, acima de
// tudo, que a SAÍDA NUNCA traz link, token nem senha, nem o endereço do banco num erro inesperado.
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { criarBanco, type Banco } from "../../../src/shared/banco.js";
import { criarBancoDoArquivo, type BancoDoArquivo } from "../../apoio/banco.js";
import { criarUsuarioNoBanco } from "../../apoio/fabricas.js";

const PASTA_DA_API = resolve(import.meta.dirname, "../../..");
const HASH_DE_SENHA =
  "$argon2id$v=19$m=65536,t=3,p=1$c2FsdGVzYWx0c2FsdHNhbHQ$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaGhhc2g";

let doArquivo: BancoDoArquivo;
let banco: Banco;
let falsoMailpit: Server;
let portaDoMailpit = 0;
let mailpitFora = false;
let recebidas: string[] = [];
const prisma = () => banco.administracao;

beforeAll(async () => {
  doArquivo = await criarBancoDoArquivo();
  banco = criarBanco({ url: doArquivo.url, conexoes: { publico: 1, administracao: 3 } });
  falsoMailpit = createServer((pedido, resposta) => {
    const pedacos: Buffer[] = [];
    pedido.on("data", (pedaco: Buffer) => pedacos.push(pedaco));
    pedido.on("end", () => {
      if (mailpitFora) {
        resposta.writeHead(500).end();
        return;
      }
      recebidas.push(Buffer.concat(pedacos).toString("utf8"));
      resposta.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>((resolver) => falsoMailpit.listen(0, "127.0.0.1", resolver));
  portaDoMailpit = (falsoMailpit.address() as AddressInfo).port;
});
afterAll(async () => {
  await new Promise<void>((resolver) => {
    falsoMailpit.close(() => {
      resolver();
    });
  });
  await banco.fechar();
  await doArquivo.apagar();
});
beforeEach(async () => {
  mailpitFora = false;
  recebidas = [];
  await prisma().atividade.deleteMany();
  await prisma().token.deleteMany();
  await prisma().sessao.deleteMany();
  await prisma().usuario.updateMany({ data: { convidadoPor: null } });
  await prisma().usuario.deleteMany();
});

/**
 * Roda o comando como processo, com um ambiente mínimo e só o que ele precisa. É assíncrono de propósito: o
 * falso Mailpit roda neste mesmo processo e precisa continuar respondendo enquanto o comando roda.
 */
function rodar(
  comando: "criar-admin" | "recuperar-admin",
  argumentos: string[],
  ambiente: Record<string, string> = {},
): Promise<{ codigo: number | null; saida: string; stdout: string; stderr: string }> {
  return new Promise((resolver, rejeitar) => {
    const filho = spawn(process.execPath, ["--import", "tsx", `src/cli/${comando}.ts`, ...argumentos], {
      cwd: PASTA_DA_API,
      env: {
        PATH: process.env["PATH"] ?? "",
        SystemRoot: process.env["SystemRoot"] ?? "",
        NODE_ENV: "test",
        DATABASE_URL: doArquivo.url,
        SEGREDO_DA_APLICACAO: Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1)).toString("base64"),
        URL_DA_ADMIN: "https://bahiafalcao.com.br/admin",
        EMAIL_PROVEDOR: "mailpit",
        MAILPIT_URL: `http://127.0.0.1:${String(portaDoMailpit)}`,
        LOG_NIVEL: "fatal",
        ...ambiente,
      },
    });
    let stdout = "";
    let stderr = "";
    filho.stdout.setEncoding("utf8").on("data", (pedaco: string) => (stdout += pedaco));
    filho.stderr.setEncoding("utf8").on("data", (pedaco: string) => (stderr += pedaco));
    const limite = setTimeout(() => {
      filho.kill();
      rejeitar(new Error("o comando passou de 60 s"));
    }, 60_000);
    filho.on("close", (codigo) => {
      clearTimeout(limite);
      resolver({ codigo, saida: `${stdout}${stderr}`, stdout, stderr });
    });
  });
}

/** O que NUNCA pode aparecer na saída de um comando de instalação. */
const NUNCA_NA_SAIDA = /#token=|primeiro-acesso|redefinir-senha|https?:\/\/|[A-Za-z0-9_-]{43}|argon2|postgresql:\/\//i;

describe("criar-admin (CA1.1, D26)", { timeout: 120_000 }, () => {
  it("cria o Administrador, manda o convite e imprime só uma mensagem segura (código 0)", async () => {
    const resultado = await rodar("criar-admin", ["--nome", "Maria da Silva", "--email", "maria.silva@exemplo.com"]);

    expect(resultado.codigo).toBe(0);
    expect(resultado.stdout).toContain("Convite enviado para m***@exemplo.com");
    expect(resultado.saida).not.toMatch(NUNCA_NA_SAIDA);
    expect(resultado.saida).not.toContain("maria.silva");
    expect(recebidas).toHaveLength(1);
    expect(recebidas[0]).toContain("primeiro-acesso#token=");
  });

  it("grava o Administrador pendente e a atividade sem pessoa", async () => {
    await rodar("criar-admin", ["--nome", "Maria da Silva", "--email", "maria.silva@exemplo.com"]);

    const usuario = await prisma().usuario.findUnique({ where: { email: "maria.silva@exemplo.com" } });
    expect(usuario).toMatchObject({ papel: "admin", situacao: "convidado", senhaHash: null });
    const atividade = await prisma().atividade.findFirst({ where: { acao: "criar_admin_cli" } });
    expect(atividade?.usuarioId).toBeNull();
  });

  it("e-mail fora do ar: falha (código 1) sem mostrar o link; rodar de novo reenvia", async () => {
    mailpitFora = true;
    const falhou = await rodar("criar-admin", ["--nome=Maria da Silva", "--email=maria.silva@exemplo.com"]);
    mailpitFora = false;
    const reenviou = await rodar("criar-admin", ["--nome=Maria da Silva", "--email=maria.silva@exemplo.com"]);

    expect(falhou.codigo).toBe(1);
    expect(falhou.stderr).toMatch(/rode o comando de novo/i);
    expect(falhou.saida).not.toMatch(NUNCA_NA_SAIDA);
    expect(reenviou.codigo).toBe(0);
    expect(reenviou.stdout).toContain("reenviado");
    expect(recebidas).toHaveLength(1);
  });

  it("já existe um Administrador ativo: recusa (código 1) e não manda e-mail", async () => {
    await criarUsuarioNoBanco(prisma(), { papel: "admin", senhaHash: HASH_DE_SENHA });

    const resultado = await rodar("criar-admin", ["--nome", "Maria da Silva", "--email", "maria.silva@exemplo.com"]);

    expect(resultado.codigo).toBe(1);
    expect(recebidas).toHaveLength(0);
  });

  it.each([
    ["sem argumentos", []],
    ["sem o e-mail", ["--nome", "Maria da Silva"]],
    ["argumento desconhecido", ["--nome", "Maria", "--email", "a@exemplo.com", "--senha", "x"]],
  ])("%s: código 2 e nenhuma mudança no banco", async (_caso, argumentos) => {
    const resultado = await rodar("criar-admin", argumentos);

    expect(resultado.codigo).toBe(2);
    expect(await prisma().usuario.count()).toBe(0);
  });

  it("banco fora do ar: 'erro inesperado' só com o nome do erro, nunca o endereço do banco", async () => {
    const resultado = await rodar("criar-admin", ["--nome", "Maria da Silva", "--email", "maria.silva@exemplo.com"], {
      DATABASE_URL: "postgresql://usuario:senha-secreta@127.0.0.1:1/banco",
    });

    expect(resultado.codigo).toBe(1);
    expect(resultado.stderr).toMatch(/Erro inesperado/);
    expect(resultado.saida).not.toMatch(/senha-secreta|postgresql:\/\/|usuario:/);
  });

  it("configuração inválida: mostra só o nome da variável (código 1)", async () => {
    const resultado = await rodar("criar-admin", ["--nome", "Maria da Silva", "--email", "maria.silva@exemplo.com"], {
      SEGREDO_DA_APLICACAO: "",
    });

    expect(resultado.codigo).toBe(1);
    expect(resultado.stderr).toContain("SEGREDO_DA_APLICACAO");
  });
});

describe("recuperar-admin (CA1.16, D32)", { timeout: 120_000 }, () => {
  it("manda o link de redefinição a um Administrador ativo; a saída não traz link nem senha (código 0)", async () => {
    const admin = await criarUsuarioNoBanco(prisma(), { papel: "admin", senhaHash: HASH_DE_SENHA });

    const resultado = await rodar("recuperar-admin", ["--email", admin.email ?? ""]);

    expect(resultado.codigo).toBe(0);
    expect(resultado.stdout).toContain("Link de redefinição de senha enviado para");
    expect(resultado.saida).not.toMatch(NUNCA_NA_SAIDA);
    expect(recebidas).toHaveLength(1);
    expect(recebidas[0]).toContain("redefinir-senha#token=");
    const atividade = await prisma().atividade.findFirst({ where: { acao: "recuperar_admin_cli" } });
    expect(atividade?.usuarioId).toBeNull();
  });

  it("quem não é Administrador ativo: recusa (código 1) e não manda e-mail", async () => {
    const editor = await criarUsuarioNoBanco(prisma(), { papel: "editor", senhaHash: HASH_DE_SENHA });

    const resultado = await rodar("recuperar-admin", ["--email", editor.email ?? ""]);

    expect(resultado.codigo).toBe(1);
    expect(recebidas).toHaveLength(0);
  });

  it("sem o e-mail: código 2", async () => {
    expect((await rodar("recuperar-admin", [])).codigo).toBe(2);
  });
});

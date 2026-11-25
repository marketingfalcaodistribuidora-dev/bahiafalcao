// Registro de atividades (spec 002, T009; RN25; CA7.7): quem, quando, o quê e o IP, com um resumo
// estruturado e curto, sem nome, e-mail, senha, token nem link. O histórico nunca se apaga com a pessoa.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registrarAtividade } from "../../../src/modules/atividades/atividades.js";
import { criarBanco, type Banco } from "../../../src/shared/banco.js";
import { criarBancoDoArquivo, type BancoDoArquivo } from "../../apoio/banco.js";
import { AGORA_DE_TESTE, criarUsuarioNoBanco } from "../../apoio/fabricas.js";

let doArquivo: BancoDoArquivo;
let banco: Banco;
beforeAll(async () => {
  doArquivo = await criarBancoDoArquivo();
  banco = criarBanco({ url: doArquivo.url, conexoes: { publico: 2, administracao: 5 } });
});
afterAll(async () => {
  await banco.fechar();
  await doArquivo.apagar();
});
const prisma = () => banco.administracao;

describe("registrarAtividade", () => {
  it("grava quem, o quê, o IP e quando", async () => {
    const usuario = await criarUsuarioNoBanco(prisma());

    await registrarAtividade(prisma(), {
      usuarioId: usuario.id,
      acao: "login",
      ip: "203.0.113.7",
      agora: AGORA_DE_TESTE,
    });

    const linha = await prisma().atividade.findFirstOrThrow({ where: { usuarioId: usuario.id } });
    expect(linha).toMatchObject({ acao: "login", ip: "203.0.113.7", criadoEm: AGORA_DE_TESTE, resumo: null });
  });

  it("guarda o resumo como JSON curto e estruturado, e o alvo quando há", async () => {
    const usuario = await criarUsuarioNoBanco(prisma());
    const alvo = await criarUsuarioNoBanco(prisma());

    await registrarAtividade(prisma(), {
      usuarioId: usuario.id,
      acao: "usuario_desativado",
      alvoTipo: "usuario",
      alvoId: alvo.id,
      resumo: { papel: "editor", antes: "ativo" },
      agora: AGORA_DE_TESTE,
    });

    const linha = await prisma().atividade.findFirstOrThrow({ where: { alvoId: alvo.id } });
    expect(linha.alvoTipo).toBe("usuario");
    expect(JSON.parse(linha.resumo ?? "")).toEqual({ papel: "editor", antes: "ativo" });
    expect(linha.ip).toBeNull();
  });

  it("aceita atividade sem pessoa (comando de instalação)", async () => {
    await registrarAtividade(prisma(), { usuarioId: null, acao: "criar_admin", agora: AGORA_DE_TESTE });

    expect(await prisma().atividade.count({ where: { usuarioId: null, acao: "criar_admin" } })).toBe(1);
  });

  it("recusa um resumo acima de 200 caracteres (o banco também recusa)", async () => {
    const usuario = await criarUsuarioNoBanco(prisma());

    const erro = registrarAtividade(prisma(), {
      usuarioId: usuario.id,
      acao: "x",
      resumo: { texto: "a".repeat(300) },
      agora: AGORA_DE_TESTE,
    });

    await expect(erro).rejects.toThrow(/resumo/);
  });

  it("funciona dentro de uma transação (some junto se ela desfizer)", async () => {
    const usuario = await criarUsuarioNoBanco(prisma());

    await prisma()
      .$transaction(async (tx) => {
        await registrarAtividade(tx, { usuarioId: usuario.id, acao: "desfeita", agora: AGORA_DE_TESTE });
        throw new Error("desfaz");
      })
      .catch(() => undefined);

    expect(await prisma().atividade.count({ where: { acao: "desfeita" } })).toBe(0);
  });
});

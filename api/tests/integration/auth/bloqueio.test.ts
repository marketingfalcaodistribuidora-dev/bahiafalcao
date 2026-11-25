// Devolução da tentativa reservada (spec 002, T009; review B): um 503 da fila de hash não é senha errada.
// A devolução só desfaz o bloqueio se foi a PRÓPRIA reserva que bloqueou (senão desfaria o de outra
// tentativa concorrente), e a linha de e-mail desconhecido que volta a zero some, também em corrida.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  devolverTentativaDesconhecida,
  devolverTentativaDoUsuario,
  reservarTentativaDesconhecida,
  reservarTentativaDoUsuario,
} from "../../../src/modules/auth/bloqueio.js";
import { criarBanco, type Banco } from "../../../src/shared/banco.js";
import { criarBancoDoArquivo, type BancoDoArquivo } from "../../apoio/banco.js";
import { AGORA_DE_TESTE, criarUsuarioNoBanco } from "../../apoio/fabricas.js";

const regras = { tentativas: 5, janelaMin: 15, pausaMin: 15 };
let doArquivo: BancoDoArquivo;
let banco: Banco;
const prisma = () => banco.administracao;

beforeAll(async () => {
  doArquivo = await criarBancoDoArquivo();
  banco = criarBanco({ url: doArquivo.url, conexoes: { publico: 2, administracao: 5 } });
});
afterAll(async () => {
  await banco.fechar();
  await doArquivo.apagar();
});
beforeEach(async () => {
  await prisma().tentativaDesconhecida.deleteMany();
});

describe("devolverTentativaDoUsuario", () => {
  it("devolve uma falha, e desfaz o bloqueio só se foi esta reserva que bloqueou", async () => {
    const usuario = await criarUsuarioNoBanco(prisma());
    for (let i = 0; i < 5; i++) {
      await reservarTentativaDoUsuario(prisma(), { usuarioId: usuario.id, agora: AGORA_DE_TESTE, regras });
    }

    await devolverTentativaDoUsuario(prisma(), { usuarioId: usuario.id, tentativas: 5, eraBloqueio: true });

    const depois = await prisma().usuario.findUniqueOrThrow({ where: { id: usuario.id } });
    expect(depois).toMatchObject({ tentativasFalhas: 4, bloqueadoAte: null });
  });

  it("uma devolução de OUTRA tentativa (que não bloqueou) não desfaz o bloqueio já gravado", async () => {
    const usuario = await criarUsuarioNoBanco(prisma());
    for (let i = 0; i < 5; i++) {
      await reservarTentativaDoUsuario(prisma(), { usuarioId: usuario.id, agora: AGORA_DE_TESTE, regras });
    }

    await devolverTentativaDoUsuario(prisma(), { usuarioId: usuario.id, tentativas: 5, eraBloqueio: false });

    const depois = await prisma().usuario.findUniqueOrThrow({ where: { id: usuario.id } });
    expect(depois.tentativasFalhas).toBe(4);
    expect(depois.bloqueadoAte).not.toBeNull();
  });

  it("nunca deixa a contagem negativa", async () => {
    const usuario = await criarUsuarioNoBanco(prisma());

    await devolverTentativaDoUsuario(prisma(), { usuarioId: usuario.id, tentativas: 5, eraBloqueio: false });

    const depois = await prisma().usuario.findUniqueOrThrow({ where: { id: usuario.id } });
    expect(depois.tentativasFalhas).toBe(0);
  });
});

describe("devolverTentativaDesconhecida", () => {
  const chave = "a".repeat(32);

  it("a linha que nasceu com esta tentativa some", async () => {
    await reservarTentativaDesconhecida(prisma(), { chave, agora: AGORA_DE_TESTE, regras });

    await devolverTentativaDesconhecida(prisma(), { chave, tentativas: 5, eraBloqueio: false });

    expect(await prisma().tentativaDesconhecida.count()).toBe(0);
  });

  it("a linha com outras falhas fica, com uma a menos", async () => {
    for (let i = 0; i < 3; i++) await reservarTentativaDesconhecida(prisma(), { chave, agora: AGORA_DE_TESTE, regras });

    await devolverTentativaDesconhecida(prisma(), { chave, tentativas: 5, eraBloqueio: false });

    const linha = await prisma().tentativaDesconhecida.findUniqueOrThrow({ where: { chave } });
    expect(linha.falhas).toBe(2);
  });

  it("duas devoluções ao mesmo tempo, que levam a linha de 2 a 0, não deixam a linha para trás", async () => {
    for (let i = 0; i < 2; i++) await reservarTentativaDesconhecida(prisma(), { chave, agora: AGORA_DE_TESTE, regras });

    await Promise.all([
      devolverTentativaDesconhecida(prisma(), { chave, tentativas: 5, eraBloqueio: false }),
      devolverTentativaDesconhecida(prisma(), { chave, tentativas: 5, eraBloqueio: false }),
    ]);

    expect(await prisma().tentativaDesconhecida.count()).toBe(0);
  });

  it("desfaz o bloqueio só se foi esta reserva que bloqueou", async () => {
    for (let i = 0; i < 5; i++) await reservarTentativaDesconhecida(prisma(), { chave, agora: AGORA_DE_TESTE, regras });

    await devolverTentativaDesconhecida(prisma(), { chave, tentativas: 5, eraBloqueio: false });
    const mantido = await prisma().tentativaDesconhecida.findUniqueOrThrow({ where: { chave } });
    await devolverTentativaDesconhecida(prisma(), { chave, tentativas: 5, eraBloqueio: true });
    const desfeito = await prisma().tentativaDesconhecida.findUniqueOrThrow({ where: { chave } });

    expect(mantido.bloqueadoAte).not.toBeNull();
    expect(desfeito.bloqueadoAte).toBeNull();
  });
});

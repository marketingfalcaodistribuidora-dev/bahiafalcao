// Tokens de e-mail no banco real (spec 002, T004; RN23; CA2.5, CA2.9, CA4.2, CA5.2, CA5.5, CA7.4):
// só o hash é guardado, o uso é único e atômico, vale só dentro do prazo e só para a pessoa no estado
// certo (convidada para o convite; ativa para redefinir e trocar e-mail), e reenviar invalida o
// anterior sem apagar (a contagem de pedidos por hora precisa dele).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { criarBanco, type Banco } from "../../../src/shared/banco.js";
import {
  apagarTokensDoUsuario,
  consultarLink,
  consumirToken,
  contarPedidosNaUltimaHora,
  emitirToken,
  hashDoToken,
  invalidarTokensDoUsuario,
} from "../../../src/modules/auth/tokens.js";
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

const UMA_HORA = 60 * 60 * 1000;
const agoraMais = (ms: number) => new Date(AGORA_DE_TESTE.getTime() + ms);
const prisma = () => banco.administracao;

async function emitir(
  usuarioId: string,
  tipo: "convite" | "redefinir_senha" | "trocar_email",
  extras: { validadeMs?: number; agora?: Date; emailNovo?: string } = {},
) {
  const { validadeMs = UMA_HORA, agora = AGORA_DE_TESTE, emailNovo } = extras;
  return prisma().$transaction((tx) =>
    emitirToken(tx, { usuarioId, tipo, validadeMs, agora, ...(emailNovo && { emailNovo }) }),
  );
}

const consumir = (token: string, tipo: "convite" | "redefinir_senha" | "trocar_email", agora = AGORA_DE_TESTE) =>
  prisma().$transaction((tx) => consumirToken(tx, { token, tipo, agora }));

describe("emitirToken (CA7.4)", () => {
  it("guarda só o hash: o token em si não está em nenhuma coluna", async () => {
    const usuario = await criarUsuarioNoBanco(prisma(), { situacao: "convidado" });

    const { token } = await emitir(usuario.id, "convite", { validadeMs: 7 * 24 * UMA_HORA });

    const linhas = await prisma().token.findMany({ where: { usuarioId: usuario.id } });
    expect(linhas).toHaveLength(1);
    expect(linhas[0]?.hash).toBe(hashDoToken(token));
    expect(JSON.stringify(linhas)).not.toContain(token);
    expect(linhas[0]?.expiraEm).toEqual(agoraMais(7 * 24 * UMA_HORA));
  });

  it("invalida, sem apagar, os links pendentes do mesmo tipo da mesma pessoa, e só eles", async () => {
    const usuario = await criarUsuarioNoBanco(prisma());
    const outraPessoa = await criarUsuarioNoBanco(prisma());
    const antigo = await emitir(usuario.id, "redefinir_senha");
    const deOutroTipo = await emitir(usuario.id, "trocar_email", { emailNovo: "novo@exemplo.com" });
    const deOutraPessoa = await emitir(outraPessoa.id, "redefinir_senha");

    const novo = await emitir(usuario.id, "redefinir_senha", { agora: agoraMais(1_000) });

    expect(await consumir(antigo.token, "redefinir_senha")).toBeNull();
    expect(await consumir(novo.token, "redefinir_senha", agoraMais(1_000))).not.toBeNull();
    expect(await consumir(deOutroTipo.token, "trocar_email")).not.toBeNull();
    expect(await consumir(deOutraPessoa.token, "redefinir_senha")).not.toBeNull();
    const linha = await prisma().token.findUnique({ where: { hash: hashDoToken(antigo.token) } });
    expect(linha?.invalidadoEm).toEqual(agoraMais(1_000));
  });
});

describe("consumirToken: uso único (CA4.2)", () => {
  it("devolve a pessoa e o e-mail novo, e a segunda tentativa não funciona", async () => {
    const usuario = await criarUsuarioNoBanco(prisma());
    const { token } = await emitir(usuario.id, "trocar_email", { emailNovo: "troca@exemplo.com" });

    const primeira = await consumir(token, "trocar_email");
    const segunda = await consumir(token, "trocar_email");

    expect(primeira).toEqual({ usuarioId: usuario.id, emailNovo: "troca@exemplo.com" });
    expect(segunda).toBeNull();
  });

  it("com quatro pedidos ao mesmo tempo, só um consegue", async () => {
    const usuario = await criarUsuarioNoBanco(prisma());
    const { token } = await emitir(usuario.id, "redefinir_senha");

    const resultados = await Promise.all(Array.from({ length: 4 }, () => consumir(token, "redefinir_senha")));

    expect(resultados.filter((resultado) => resultado !== null)).toHaveLength(1);
  });
});

describe("consumirToken: o que não vale (CA2.5, CA2.9, CA5.5)", () => {
  it("recusa token inexistente e token de outro tipo", async () => {
    const usuario = await criarUsuarioNoBanco(prisma());
    const { token } = await emitir(usuario.id, "redefinir_senha");

    expect(await consumir("token-que-nao-existe", "redefinir_senha")).toBeNull();
    expect(await consumir(token, "convite")).toBeNull();
    expect(await consumir(token, "trocar_email")).toBeNull();
  });

  it("vale até o último instante do prazo e deixa de valer no instante em que vence", async () => {
    const usuario = await criarUsuarioNoBanco(prisma());
    const dentro = await emitir(usuario.id, "redefinir_senha", { validadeMs: UMA_HORA });
    expect(await consumir(dentro.token, "redefinir_senha", agoraMais(UMA_HORA - 1))).not.toBeNull();

    const vencido = await emitir(usuario.id, "redefinir_senha", { validadeMs: UMA_HORA });
    expect(await consumir(vencido.token, "redefinir_senha", agoraMais(UMA_HORA))).toBeNull();
  });

  it("o convite só vale para quem está convidado", async () => {
    const convidado = await criarUsuarioNoBanco(prisma(), { situacao: "convidado" });
    const jaAtivo = await criarUsuarioNoBanco(prisma());
    const deConvidado = await emitir(convidado.id, "convite");
    const deAtivo = await emitir(jaAtivo.id, "convite");

    expect(await consumir(deAtivo.token, "convite")).toBeNull();
    expect(await consumir(deConvidado.token, "convite")).toEqual({ usuarioId: convidado.id, emailNovo: null });
  });

  it.each(["desativado", "excluido", "convidado"] as const)(
    "redefinir senha e trocar e-mail não valem para quem está %s",
    async (situacao) => {
      const usuario = await criarUsuarioNoBanco(
        prisma(),
        situacao === "excluido"
          ? { situacao, nome: null, email: null, senhaHash: null, excluidoEm: AGORA_DE_TESTE }
          : { situacao },
      );
      const redefinir = await emitir(usuario.id, "redefinir_senha");
      const trocar = await emitir(usuario.id, "trocar_email", { emailNovo: "x@exemplo.com" });

      expect(await consumir(redefinir.token, "redefinir_senha")).toBeNull();
      expect(await consumir(trocar.token, "trocar_email")).toBeNull();
    },
  );

  it("um link emitido para quem estava ativo deixa de valer se a pessoa for desativada depois", async () => {
    const usuario = await criarUsuarioNoBanco(prisma());
    const { token } = await emitir(usuario.id, "redefinir_senha");

    await prisma().usuario.update({ where: { id: usuario.id }, data: { situacao: "desativado" } });

    expect(await consumir(token, "redefinir_senha")).toBeNull();
  });
});

describe("consultarLink (a consulta barata que vem antes do hash, CA5.9)", () => {
  it("devolve a pessoa de um link que vale (id, nome, e-mail, papel e criação), sem gastá-lo", async () => {
    const usuario = await criarUsuarioNoBanco(prisma());
    const { token } = await emitir(usuario.id, "redefinir_senha");

    const primeira = await prisma().$transaction((tx) =>
      consultarLink(tx, { token, tipo: "redefinir_senha", agora: AGORA_DE_TESTE }),
    );
    const depois = await consumir(token, "redefinir_senha");

    expect(primeira).toEqual({
      usuarioId: usuario.id,
      nome: usuario.nome,
      email: usuario.email,
      papel: usuario.papel,
      criadoEm: usuario.criadoEm,
    });
    expect(depois).not.toBeNull();
  });

  it("não devolve nada de um link inexistente, de outro tipo, vencido, usado, invalidado ou de quem não está no estado certo", async () => {
    const ativo = await criarUsuarioNoBanco(prisma());
    const desativado = await criarUsuarioNoBanco(prisma(), { situacao: "desativado" });
    const valido = await emitir(ativo.id, "redefinir_senha");
    const usado = await emitir(ativo.id, "trocar_email", { emailNovo: "usado@exemplo.com" });
    await consumir(usado.token, "trocar_email");
    const vencido = await emitir(ativo.id, "convite", { validadeMs: 1_000 });
    const deDesativado = await emitir(desativado.id, "redefinir_senha");
    const consultar = (token: string, tipo: "convite" | "redefinir_senha" | "trocar_email") =>
      prisma().$transaction((tx) => consultarLink(tx, { token, tipo, agora: AGORA_DE_TESTE }));

    expect(await consultar("inexistente", "redefinir_senha")).toBeNull();
    expect(await consultar(valido.token, "convite")).toBeNull();
    expect(await consultar(usado.token, "trocar_email")).toBeNull();
    expect(await consultar(deDesativado.token, "redefinir_senha")).toBeNull();
    await prisma().token.update({
      where: { hash: hashDoToken(vencido.token) },
      data: { criadoEm: agoraMais(-2 * UMA_HORA), expiraEm: agoraMais(-1) },
    });
    expect(await consultar(vencido.token, "convite")).toBeNull();
    await emitir(ativo.id, "redefinir_senha", { agora: agoraMais(10) });
    expect(await consultar(valido.token, "redefinir_senha")).toBeNull();
  });
});

describe("pedidos por hora (CA5.2)", () => {
  it("conta os links criados na última hora, mesmo os já invalidados, só do tipo e da pessoa", async () => {
    const usuario = await criarUsuarioNoBanco(prisma());
    const outra = await criarUsuarioNoBanco(prisma());
    const agora = agoraMais(2 * UMA_HORA);
    await emitir(usuario.id, "redefinir_senha", { agora: agoraMais(UMA_HORA / 2) });
    await emitir(usuario.id, "redefinir_senha", { agora: agoraMais(UMA_HORA + 1) });
    await emitir(usuario.id, "redefinir_senha", { agora: agoraMais(UMA_HORA + 2) });
    await emitir(usuario.id, "trocar_email", { agora: agoraMais(UMA_HORA + 3), emailNovo: "a@exemplo.com" });
    await emitir(outra.id, "redefinir_senha", { agora: agoraMais(UMA_HORA + 4) });

    const total = await contarPedidosNaUltimaHora(prisma(), { usuarioId: usuario.id, tipo: "redefinir_senha", agora });

    expect(total).toBe(2);
  });
});

describe("invalidar e apagar os links de uma pessoa (RN8, RN9, RN15)", () => {
  it("invalidarTokensDoUsuario invalida todos os pendentes, ou só os dos tipos pedidos", async () => {
    const usuario = await criarUsuarioNoBanco(prisma());
    const redefinir = await emitir(usuario.id, "redefinir_senha");
    const trocar = await emitir(usuario.id, "trocar_email", { emailNovo: "b@exemplo.com" });

    await prisma().$transaction((tx) =>
      invalidarTokensDoUsuario(tx, { usuarioId: usuario.id, agora: AGORA_DE_TESTE, tipos: ["redefinir_senha"] }),
    );
    expect(await consumir(redefinir.token, "redefinir_senha")).toBeNull();
    expect(await consumir(trocar.token, "trocar_email")).not.toBeNull();

    const outro = await emitir(usuario.id, "redefinir_senha");
    const outroTrocar = await emitir(usuario.id, "trocar_email", { emailNovo: "c@exemplo.com" });
    await prisma().$transaction((tx) => invalidarTokensDoUsuario(tx, { usuarioId: usuario.id, agora: AGORA_DE_TESTE }));
    expect(await consumir(outro.token, "redefinir_senha")).toBeNull();
    expect(await consumir(outroTrocar.token, "trocar_email")).toBeNull();
  });

  it("apagarTokensDoUsuario tira as linhas, inclusive o e-mail novo", async () => {
    const usuario = await criarUsuarioNoBanco(prisma());
    await emitir(usuario.id, "trocar_email", { emailNovo: "apagar@exemplo.com" });
    await emitir(usuario.id, "redefinir_senha");

    await prisma().$transaction((tx) => apagarTokensDoUsuario(tx, usuario.id));

    expect(await prisma().token.count({ where: { usuarioId: usuario.id } })).toBe(0);
  });
});

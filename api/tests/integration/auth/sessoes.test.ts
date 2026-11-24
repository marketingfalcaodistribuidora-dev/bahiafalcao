// Sessões no PostgreSQL real (spec 002, T006; RN16, RN17, RN18; CA1.4, CA1.14, CA3.4, CA7.5):
// o token opaco de 256 bits com só o hash no banco, a validade, o "último uso" a cada minuto, revogar
// uma, as outras e todas, e listar só as próprias. E as invariantes que a migration nova põe no banco.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { criarBanco, type Banco } from "../../../src/shared/banco.js";
import {
  RegistroDeUsoDaSessao,
  criarSessao,
  listarSessoes,
  revogarOutrasSessoes,
  revogarSessao,
  revogarTodasAsSessoes,
  tocarSessao,
} from "../../../src/modules/auth/sessoes.js";
import { hashDoToken } from "../../../src/modules/auth/tokens.js";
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

const MINUTO = 60 * 1000;
const HORA = 60 * MINUTO;
const DIA = 24 * HORA;
const configuracao = { inatividadeMin: 480, lembrarDias: 30, tetoDias: 90 };
const prisma = () => banco.administracao;
const depois = (ms: number) => new Date(AGORA_DE_TESTE.getTime() + ms);
const CHROME_NO_WINDOWS =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

function nova(usuarioId: string, ajustes: { lembrar?: boolean; userAgent?: string; ip?: string; agora?: Date } = {}) {
  const { lembrar = false, userAgent = CHROME_NO_WINDOWS, ip = "203.0.113.7", agora = AGORA_DE_TESTE } = ajustes;
  return prisma().$transaction((tx) => criarSessao(tx, { usuarioId, lembrar, userAgent, ip, agora, configuracao }));
}

describe("criarSessao (CA1.4, CA7.5)", () => {
  it("devolve um token opaco de 256 bits e guarda só o SHA-256 dele", async () => {
    const usuario = await criarUsuarioNoBanco(prisma());

    const { token, sessao } = await nova(usuario.id);

    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const linha = await prisma().sessao.findUniqueOrThrow({ where: { id: sessao.id } });
    expect(linha.tokenHash).toBe(hashDoToken(token));
    expect(JSON.stringify(linha)).not.toContain(token);
  });

  it("cada sessão nasce com um token diferente, nunca reaproveitado", async () => {
    const usuario = await criarUsuarioNoBanco(prisma());

    const a = await nova(usuario.id);
    const b = await nova(usuario.id);

    expect(a.token).not.toBe(b.token);
  });

  it("sem 'Manter conectado': vale 8 horas, com teto de 90 dias", async () => {
    const usuario = await criarUsuarioNoBanco(prisma());

    const { sessao } = await nova(usuario.id);

    const linha = await prisma().sessao.findUniqueOrThrow({ where: { id: sessao.id } });
    expect(linha.expiraEm).toEqual(depois(8 * HORA));
    expect(linha.limiteEm).toEqual(depois(90 * DIA));
    expect(linha.lembrar).toBe(false);
    expect(linha.criadaEm).toEqual(AGORA_DE_TESTE);
    expect(linha.ultimoUso).toEqual(AGORA_DE_TESTE);
  });

  it("com 'Manter conectado': vale 30 dias sem uso", async () => {
    const usuario = await criarUsuarioNoBanco(prisma());

    const { sessao } = await nova(usuario.id, { lembrar: true });

    const linha = await prisma().sessao.findUniqueOrThrow({ where: { id: sessao.id } });
    expect(linha.expiraEm).toEqual(depois(30 * DIA));
    expect(linha.lembrar).toBe(true);
  });

  it("guarda o navegador e o sistema da lista fechada, nunca o texto cru do cabeçalho", async () => {
    const usuario = await criarUsuarioNoBanco(prisma());

    const { sessao } = await nova(usuario.id, { userAgent: CHROME_NO_WINDOWS, ip: "203.0.113.7" });

    const linha = await prisma().sessao.findUniqueOrThrow({ where: { id: sessao.id } });
    expect(linha).toMatchObject({ navegador: "Chrome", sistema: "Windows", ip: "203.0.113.7" });
    expect(JSON.stringify(linha)).not.toContain("Mozilla");
  });
});

describe("tocarSessao: renova a validade e escreve no máximo uma vez por minuto (CA3.4)", () => {
  async function sessaoNova(lembrar = false) {
    const usuario = await criarUsuarioNoBanco(prisma());
    const { sessao } = await nova(usuario.id, { lembrar });
    return { usuario, sessao };
  }

  it("a validade acompanha o uso: 8 horas depois do último acesso", async () => {
    const { sessao } = await sessaoNova();
    const registro = new RegistroDeUsoDaSessao();

    await tocarSessao(prisma(), registro, { sessao, agora: depois(3 * HORA), configuracao });

    const linha = await prisma().sessao.findUniqueOrThrow({ where: { id: sessao.id } });
    expect(linha.ultimoUso).toEqual(depois(3 * HORA));
    expect(linha.expiraEm).toEqual(depois(11 * HORA));
  });

  it("duas requisições no mesmo minuto escrevem uma vez só", async () => {
    const { sessao } = await sessaoNova();
    const registro = new RegistroDeUsoDaSessao();

    await tocarSessao(prisma(), registro, { sessao, agora: depois(10 * MINUTO), configuracao });
    await tocarSessao(prisma(), registro, { sessao, agora: depois(10 * MINUTO + 30_000), configuracao });

    const linha = await prisma().sessao.findUniqueOrThrow({ where: { id: sessao.id } });
    expect(linha.ultimoUso).toEqual(depois(10 * MINUTO));
  });

  it("nunca passa do teto de 90 dias, mesmo no 'Manter conectado'", async () => {
    const { sessao } = await sessaoNova(true);
    const registro = new RegistroDeUsoDaSessao();

    await tocarSessao(prisma(), registro, { sessao, agora: depois(80 * DIA), configuracao });

    const linha = await prisma().sessao.findUniqueOrThrow({ where: { id: sessao.id } });
    expect(linha.expiraEm).toEqual(depois(90 * DIA));
  });

  it("sessão que já foi revogada: a escrita não falha nem cria nada", async () => {
    const { usuario, sessao } = await sessaoNova();
    await prisma().$transaction((tx) => revogarSessao(tx, { usuarioId: usuario.id, sessaoId: sessao.id }));
    const falhas: unknown[] = [];

    await tocarSessao(prisma(), new RegistroDeUsoDaSessao(), {
      sessao,
      agora: depois(MINUTO),
      configuracao,
      aoFalhar: (erro) => falhas.push(erro),
    });

    expect(await prisma().sessao.count({ where: { id: sessao.id } })).toBe(0);
    expect(falhas).toEqual([]);
  });
});

describe("revogar (RN17, RN18, CA1.14)", () => {
  it("revogar uma apaga a linha, e só se for da própria pessoa", async () => {
    const dona = await criarUsuarioNoBanco(prisma());
    const outra = await criarUsuarioNoBanco(prisma());
    const { sessao } = await nova(dona.id);

    const deOutra = await prisma().$transaction((tx) =>
      revogarSessao(tx, { usuarioId: outra.id, sessaoId: sessao.id }),
    );
    const daDona = await prisma().$transaction((tx) => revogarSessao(tx, { usuarioId: dona.id, sessaoId: sessao.id }));

    expect(deOutra).toBe(false);
    expect(daDona).toBe(true);
    expect(await prisma().sessao.count({ where: { id: sessao.id } })).toBe(0);
  });

  it("'sair de todos os outros' mantém só a atual e não toca nas sessões de outras pessoas", async () => {
    const dona = await criarUsuarioNoBanco(prisma());
    const outra = await criarUsuarioNoBanco(prisma());
    const atual = await nova(dona.id);
    await nova(dona.id);
    await nova(dona.id);
    const deOutra = await nova(outra.id);

    const apagadas = await prisma().$transaction((tx) =>
      revogarOutrasSessoes(tx, { usuarioId: dona.id, exceto: atual.sessao.id }),
    );

    expect(apagadas).toBe(2);
    const restantes = await prisma().sessao.findMany({ where: { usuarioId: dona.id } });
    expect(restantes.map((s) => s.id)).toEqual([atual.sessao.id]);
    expect(await prisma().sessao.count({ where: { id: deOutra.sessao.id } })).toBe(1);
  });

  it("revogar todas (senha trocada, conta desativada) apaga todas as da pessoa", async () => {
    const dona = await criarUsuarioNoBanco(prisma());
    await nova(dona.id);
    await nova(dona.id);

    const apagadas = await prisma().$transaction((tx) => revogarTodasAsSessoes(tx, dona.id));

    expect(apagadas).toBe(2);
    expect(await prisma().sessao.count({ where: { usuarioId: dona.id } })).toBe(0);
  });
});

describe("listarSessoes: só as próprias (CA1.14, RN17)", () => {
  it("mostra navegador, sistema e último uso, marca a atual e não traz hash, token nem IP", async () => {
    const dona = await criarUsuarioNoBanco(prisma());
    const outra = await criarUsuarioNoBanco(prisma());
    const antiga = await nova(dona.id, {
      agora: depois(-2 * HORA),
      userAgent: "Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0",
    });
    const atual = await nova(dona.id);
    await nova(outra.id);

    const lista = await listarSessoes(prisma(), {
      usuarioId: dona.id,
      atualId: atual.sessao.id,
      agora: AGORA_DE_TESTE,
    });

    expect(lista).toEqual([
      { id: atual.sessao.id, navegador: "Chrome", sistema: "Windows", ultimoUso: AGORA_DE_TESTE, atual: true },
      { id: antiga.sessao.id, navegador: "Firefox", sistema: "Linux", ultimoUso: depois(-2 * HORA), atual: false },
    ]);
    expect(JSON.stringify(lista)).not.toMatch(/hash|token|203\.0\.113/i);
  });

  it("não lista sessão vencida", async () => {
    const dona = await criarUsuarioNoBanco(prisma());
    const vencida = await nova(dona.id, { agora: depois(-2 * DIA) });
    const viva = await nova(dona.id);

    const lista = await listarSessoes(prisma(), { usuarioId: dona.id, atualId: viva.sessao.id, agora: AGORA_DE_TESTE });

    expect(lista.map((s) => s.id)).toEqual([viva.sessao.id]);
    expect(lista.map((s) => s.id)).not.toContain(vencida.sessao.id);
  });
});

describe("invariantes no banco (migration invariantes_de_acesso)", () => {
  it("uma sessão não pode expirar depois do teto", async () => {
    const usuario = await criarUsuarioNoBanco(prisma());

    const erro = prisma().sessao.create({
      data: {
        usuarioId: usuario.id,
        tokenHash: hashDoToken("teto"),
        criadaEm: AGORA_DE_TESTE,
        ultimoUso: AGORA_DE_TESTE,
        expiraEm: depois(91 * DIA),
        limiteEm: depois(90 * DIA),
      },
    });

    await expect(erro).rejects.toThrow(/sessao_expira_ate_o_limite/);
  });

  it("um token não pode expirar antes de ser criado", async () => {
    const usuario = await criarUsuarioNoBanco(prisma());

    const erro = prisma().token.create({
      data: {
        usuarioId: usuario.id,
        tipo: "redefinir_senha",
        hash: hashDoToken("expirado"),
        criadoEm: AGORA_DE_TESTE,
        expiraEm: AGORA_DE_TESTE,
      },
    });

    await expect(erro).rejects.toThrow(/token_expira_depois_de_criar/);
  });

  it("as tentativas falhas não ficam negativas", async () => {
    const usuario = await criarUsuarioNoBanco(prisma());

    const erro = prisma().usuario.update({ where: { id: usuario.id }, data: { tentativasFalhas: -1 } });

    await expect(erro).rejects.toThrow(/usuario_tentativas_nao_negativas/);
  });

  it("só um link de troca de e-mail pendente por pessoa, mesmo com dois pedidos ao mesmo tempo", async () => {
    const usuario = await criarUsuarioNoBanco(prisma());
    const pendente = (hash: string) => ({
      usuarioId: usuario.id,
      tipo: "trocar_email" as const,
      hash: hashDoToken(hash),
      criadoEm: AGORA_DE_TESTE,
      expiraEm: depois(HORA),
      emailNovo: "novo@exemplo.com",
    });

    const resultados = await Promise.allSettled([
      prisma().token.create({ data: pendente("a") }),
      prisma().token.create({ data: pendente("b") }),
    ]);

    expect(resultados.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(resultados.filter((r) => r.status === "rejected")).toHaveLength(1);
  });

  it("depois de usado ou invalidado, um novo link de troca de e-mail é aceito", async () => {
    const usuario = await criarUsuarioNoBanco(prisma());
    const dados = (hash: string) => ({
      usuarioId: usuario.id,
      tipo: "trocar_email" as const,
      hash: hashDoToken(hash),
      criadoEm: AGORA_DE_TESTE,
      expiraEm: depois(HORA),
      emailNovo: "novo@exemplo.com",
    });
    await prisma().token.create({ data: { ...dados("velho"), invalidadoEm: AGORA_DE_TESTE } });

    await expect(prisma().token.create({ data: dados("novo") })).resolves.toBeDefined();
  });
});

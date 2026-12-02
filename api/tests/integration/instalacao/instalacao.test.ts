// Comandos de instalação `criar-admin` e `recuperar-admin`, a lógica, no PostgreSQL real (spec 002, T013;
// RN2, RN11, RN25; CA1.1, CA1.16, CA7.7; D26, D32): o primeiro Administrador nasce com convite pendente e o
// link só existe no e-mail (nunca na saída), o e-mail fora do ar faz o comando falhar e rodá-lo de novo
// reenvia, e a recuperação manda um link de redefinição (nunca uma senha) a um Administrador ativo. Os dois
// gravam `atividade` sem pessoa (comando de instalação).
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { EmailSender } from "../../../src/modules/email/email.js";
import { EmailDeMemoria } from "../../../src/modules/email/memoria.js";
import { ligacoesDaAdmin } from "../../../src/modules/email/modelos.js";
import {
  ErroDeInstalacao,
  criarServicoDeInstalacao,
  type ServicoDeInstalacao,
} from "../../../src/modules/instalacao/servico.js";
import { criarBanco, type Banco } from "../../../src/shared/banco.js";
import { ErroIndisponivel } from "../../../src/shared/erros.js";
import { configuracaoDeTeste } from "../../unit/app/apoio-app.js";
import { criarBancoDoArquivo, type BancoDoArquivo } from "../../apoio/banco.js";
import { AGORA_DE_TESTE, criarUsuarioNoBanco } from "../../apoio/fabricas.js";

const HASH_DE_SENHA =
  "$argon2id$v=19$m=65536,t=3,p=1$c2FsdGVzYWx0c2FsdHNhbHQ$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaGhhc2g";
const base = configuracaoDeTeste().acesso;

let doArquivo: BancoDoArquivo;
let banco: Banco;
let email: EmailDeMemoria;
let servico: ServicoDeInstalacao;
const prisma = () => banco.administracao;

function montar(sender?: EmailSender) {
  email = new EmailDeMemoria();
  servico = criarServicoDeInstalacao({
    banco: prisma(),
    relogio: { agora: () => AGORA_DE_TESTE.getTime() },
    configuracao: base,
    email: sender ?? email,
    ligacoes: ligacoesDaAdmin(base.urlDaAdmin),
  });
}

beforeAll(async () => {
  doArquivo = await criarBancoDoArquivo();
  banco = criarBanco({ url: doArquivo.url, conexoes: { publico: 2, administracao: 5 } });
});
afterAll(async () => {
  await banco.fechar();
  await doArquivo.apagar();
});
beforeEach(async () => {
  // Cada teste começa sem Administradores nem convites: a instalação é de um banco vazio.
  await prisma().atividade.deleteMany();
  await prisma().token.deleteMany();
  await prisma().sessao.deleteMany();
  await prisma().usuario.updateMany({ data: { convidadoPor: null } });
  await prisma().usuario.deleteMany();
  montar();
});

const falhaDe = (promessa: Promise<unknown>) =>
  promessa.then(
    () => null,
    (erro: unknown) => erro,
  );
const usuarioDe = (endereco: string) => prisma().usuario.findUnique({ where: { email: endereco } });

describe("criar-admin (CA1.1, D26)", () => {
  it("cria o Administrador com convite pendente e manda o e-mail com o link; a resposta não traz link nem senha", async () => {
    const resultado = await servico.criarAdmin({ nome: "Maria da Silva", email: "  Maria.Silva@Exemplo.com " });

    const usuario = await usuarioDe("maria.silva@exemplo.com");
    expect(usuario).toMatchObject({
      nome: "Maria da Silva",
      papel: "admin",
      situacao: "convidado",
      senhaHash: null,
      convidadoPor: null,
    });
    expect(resultado).toEqual({ situacao: "criado", emailMascarado: "m***@exemplo.com" });
    expect(JSON.stringify(resultado)).not.toMatch(/token|link|senha|primeiro-acesso/i);
    expect(email.enviadas).toHaveLength(1);
    expect(email.enviadas[0]).toMatchObject({
      para: "maria.silva@exemplo.com",
      assunto: "Seu convite para a administração do catálogo Falcão",
    });
    expect(email.enviadas[0]?.texto).toMatch(/primeiro-acesso#token=[A-Za-z0-9_-]{43}/);
  });

  it("grava `criar_admin_cli` em atividade, sem pessoa (usuario_id nulo), sem nome, e-mail nem link", async () => {
    await servico.criarAdmin({ nome: "Maria da Silva", email: "maria.silva@exemplo.com" });

    const linhas = await prisma().atividade.findMany({ where: { acao: "criar_admin_cli" } });
    expect(linhas).toHaveLength(1);
    expect(linhas[0]?.usuarioId).toBeNull();
    expect(linhas[0]?.alvoId).toBe((await usuarioDe("maria.silva@exemplo.com"))?.id);
    const texto = JSON.stringify(linhas);
    for (const segredo of ["Maria", "maria.silva", "token"]) expect(texto).not.toContain(segredo);
  });

  it("e-mail fora do ar: o comando FALHA, sem mostrar o link; a conta fica pendente", async () => {
    montar({ enviar: () => Promise.reject(new Error("fora do ar")) });

    const erro = await falhaDe(servico.criarAdmin({ nome: "Maria da Silva", email: "maria.silva@exemplo.com" }));

    expect(erro).toBeInstanceOf(ErroDeInstalacao);
    expect((erro as Error).message).not.toMatch(/token|primeiro-acesso/i);
    expect((erro as Error).message).toMatch(/rode .* de novo/i);
    expect(await usuarioDe("maria.silva@exemplo.com")).toMatchObject({ situacao: "convidado", papel: "admin" });
  });

  it("rodar de novo com o mesmo e-mail reenvia o convite enquanto a conta está pendente (um só link vivo)", async () => {
    montar({ enviar: () => Promise.reject(new Error("fora do ar")) });
    await falhaDe(servico.criarAdmin({ nome: "Maria da Silva", email: "maria.silva@exemplo.com" }));
    montar();

    const resultado = await servico.criarAdmin({ nome: "Maria da Silva", email: "maria.silva@exemplo.com" });

    expect(resultado.situacao).toBe("reenviado");
    expect(await prisma().usuario.count()).toBe(1);
    expect(email.enviadas).toHaveLength(1);
    const usuario = await usuarioDe("maria.silva@exemplo.com");
    expect(
      await prisma().token.count({
        where: { usuarioId: usuario?.id ?? "", tipo: "convite", usadoEm: null, invalidadoEm: null },
      }),
    ).toBe(1);
  });

  it("rodar de novo com outro nome corrige o nome da conta pendente, e o e-mail usa o nome corrigido", async () => {
    await servico.criarAdmin({ nome: "Maria da Silva", email: "maria.silva@exemplo.com" });
    montar();

    await servico.criarAdmin({ nome: "Maria Souza", email: "maria.silva@exemplo.com" });

    expect((await usuarioDe("maria.silva@exemplo.com"))?.nome).toBe("Maria Souza");
    expect(email.enviadas[0]?.texto).toContain("Maria Souza");
  });

  it("e-mail NOVO enquanto há outro convite pendente de Administrador: recusado, sem criar ninguém", async () => {
    await servico.criarAdmin({ nome: "Maria da Silva", email: "maria.silva@exemplo.com" });

    const erro = await falhaDe(servico.criarAdmin({ nome: "Outra Pessoa", email: "outra@exemplo.com" }));

    expect(erro).toBeInstanceOf(ErroDeInstalacao);
    expect(await usuarioDe("outra@exemplo.com")).toBeNull();
  });

  it("já existe um Administrador ativo: recusado", async () => {
    await criarUsuarioNoBanco(prisma(), { papel: "admin", senhaHash: HASH_DE_SENHA });

    const erro = await falhaDe(servico.criarAdmin({ nome: "Maria da Silva", email: "maria.silva@exemplo.com" }));

    expect(erro).toBeInstanceOf(ErroDeInstalacao);
    expect(await usuarioDe("maria.silva@exemplo.com")).toBeNull();
    expect(email.enviadas).toHaveLength(0);
  });

  it("o e-mail já é de outra pessoa (que não é o convite pendente de Administrador): recusado", async () => {
    const editor = await criarUsuarioNoBanco(prisma(), { papel: "editor", senhaHash: HASH_DE_SENHA });

    const erro = await falhaDe(servico.criarAdmin({ nome: "Maria da Silva", email: editor.email ?? "" }));

    expect(erro).toBeInstanceOf(ErroDeInstalacao);
    expect((await prisma().usuario.findUniqueOrThrow({ where: { id: editor.id } })).papel).toBe("editor");
  });

  it.each([
    ["nome vazio", { nome: "", email: "a@exemplo.com" }],
    ["nome com endereço", { nome: "veja https://exemplo.com", email: "a@exemplo.com" }],
    ["nome com quebra de linha", { nome: "Ana\nSouza", email: "a@exemplo.com" }],
    ["e-mail sem arroba", { nome: "Ana Souza", email: "ana.exemplo.com" }],
    ["e-mail fora de ASCII", { nome: "Ana Souza", email: "anã@exemplo.com" }],
  ])("%s: recusado, sem criar nada nem mandar e-mail", async (_caso, dados) => {
    const erro = await falhaDe(servico.criarAdmin(dados));

    expect(erro).toBeInstanceOf(ErroDeInstalacao);
    expect(await prisma().usuario.count()).toBe(0);
    expect(email.enviadas).toHaveLength(0);
  });

  it("duas execuções ao mesmo tempo com o mesmo e-mail: um só usuário", async () => {
    const resultados = await Promise.all([
      falhaDe(servico.criarAdmin({ nome: "Maria da Silva", email: "maria.silva@exemplo.com" })),
      falhaDe(servico.criarAdmin({ nome: "Maria da Silva", email: "maria.silva@exemplo.com" })),
    ]);

    expect(resultados.filter((r) => r !== null && !(r instanceof ErroDeInstalacao))).toEqual([]);
    expect(await prisma().usuario.count()).toBe(1);
  });

  it("o e-mail entra em outra conta no meio (depois da conferência, antes de gravar): recusado como e-mail de outra conta", async () => {
    // Uma transação do teste insere o e-mail e segura a confirmação: a conferência do comando não a vê, e a
    // inserção do comando espera no índice único. Confirmada a outra, o comando recebe a violação de unicidade.
    let inserido!: () => void;
    const jaInserido = new Promise<void>((resolver) => {
      inserido = resolver;
    });
    let confirmar!: () => void;
    const aConfirmar = new Promise<void>((resolver) => {
      confirmar = resolver;
    });
    const outra = prisma().$transaction(async (tx) => {
      await criarUsuarioNoBanco(tx, { email: "disputado@exemplo.com" });
      inserido();
      await aConfirmar;
    });
    await jaInserido;

    const comando = falhaDe(servico.criarAdmin({ nome: "Maria da Silva", email: "disputado@exemplo.com" }));
    await vi.waitFor(
      async () => {
        const [linha] = await prisma().$queryRaw<{ esperando: bigint }[]>`
          SELECT count(*) AS esperando FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        expect(Number(linha?.esperando ?? 0)).toBeGreaterThanOrEqual(1);
      },
      { timeout: 10_000, interval: 10 },
    );
    confirmar();
    await outra;
    const erro = await comando;

    expect(erro).toBeInstanceOf(ErroDeInstalacao);
    expect((erro as Error).message).toBe("Este e-mail já pertence a outra conta.");
    expect(await prisma().usuario.count({ where: { papel: "admin" } })).toBe(0);
    expect(email.enviadas).toHaveLength(0);
  });

  it("banco fora do ar: o erro é o de indisponível, sem o texto interno do banco", async () => {
    const foraDoAr = criarBanco({
      url: "postgresql://ninguem@127.0.0.1:1/nada",
      conexoes: { publico: 1, administracao: 1 },
    });
    const semBanco = criarServicoDeInstalacao({
      banco: foraDoAr.administracao,
      relogio: { agora: () => AGORA_DE_TESTE.getTime() },
      configuracao: base,
      email,
      ligacoes: ligacoesDaAdmin(base.urlDaAdmin),
    });

    const erro = await falhaDe(semBanco.criarAdmin({ nome: "Maria da Silva", email: "maria.silva@exemplo.com" }));
    await foraDoAr.fechar();

    expect(erro).toBeInstanceOf(ErroIndisponivel);
    expect(email.enviadas).toHaveLength(0);
  });
});

describe("recuperar-admin (CA1.16, D32)", () => {
  it("manda um link de redefinição de senha (nunca uma senha) ao Administrador ativo e registra a ação", async () => {
    const admin = await criarUsuarioNoBanco(prisma(), { papel: "admin", senhaHash: HASH_DE_SENHA });

    const resultado = await servico.recuperarAdmin({ email: (admin.email ?? "").toUpperCase() });

    expect(JSON.stringify(resultado)).not.toMatch(/token|link|senha|redefinir/i);
    expect(email.enviadas).toHaveLength(1);
    expect(email.enviadas[0]).toMatchObject({
      para: admin.email,
      assunto: "Redefinição de senha da administração Falcão",
    });
    expect(email.enviadas[0]?.texto).toMatch(/redefinir-senha#token=[A-Za-z0-9_-]{43}/);
    expect(email.enviadas[0]?.texto).not.toMatch(/sua senha é/i);
    const linhas = await prisma().atividade.findMany({ where: { acao: "recuperar_admin_cli" } });
    expect(linhas).toHaveLength(1);
    expect(linhas[0]?.usuarioId).toBeNull();
    expect(linhas[0]?.alvoId).toBe(admin.id);
    expect(JSON.stringify(linhas)).not.toContain(admin.email ?? "x@");
  });

  it("funciona com a conta bloqueada (é o caminho de volta do único Administrador)", async () => {
    const admin = await criarUsuarioNoBanco(prisma(), {
      papel: "admin",
      senhaHash: HASH_DE_SENHA,
      tentativasFalhas: 5,
      bloqueadoAte: new Date(AGORA_DE_TESTE.getTime() + 15 * 60 * 1000),
    });

    await servico.recuperarAdmin({ email: admin.email ?? "" });

    expect(email.enviadas).toHaveLength(1);
  });

  it("repetir invalida o link anterior (um só link vivo)", async () => {
    const admin = await criarUsuarioNoBanco(prisma(), { papel: "admin", senhaHash: HASH_DE_SENHA });
    await servico.recuperarAdmin({ email: admin.email ?? "" });
    await servico.recuperarAdmin({ email: admin.email ?? "" });

    expect(
      await prisma().token.count({
        where: { usuarioId: admin.id, tipo: "redefinir_senha", usadoEm: null, invalidadoEm: null },
      }),
    ).toBe(1);
  });

  it.each([
    ["Editor ativo", () => criarUsuarioNoBanco(prisma(), { papel: "editor", senhaHash: HASH_DE_SENHA })],
    [
      "Administrador desativado",
      () => criarUsuarioNoBanco(prisma(), { papel: "admin", senhaHash: HASH_DE_SENHA, situacao: "desativado" }),
    ],
    [
      "Administrador com convite pendente",
      () => criarUsuarioNoBanco(prisma(), { papel: "admin", situacao: "convidado" }),
    ],
  ])("%s: recusado, e nenhum e-mail sai", async (_caso, criar) => {
    const pessoa = await criar();

    const erro = await falhaDe(servico.recuperarAdmin({ email: pessoa.email ?? "" }));

    expect(erro).toBeInstanceOf(ErroDeInstalacao);
    expect(email.enviadas).toHaveLength(0);
    expect(await prisma().atividade.count({ where: { acao: "recuperar_admin_cli" } })).toBe(0);
  });

  it("e-mail fora do formato: recusado antes de tocar no banco", async () => {
    const erro = await falhaDe(servico.recuperarAdmin({ email: "não é um e-mail" }));

    expect(erro).toBeInstanceOf(ErroDeInstalacao);
    expect((erro as Error).message).toBe("E-mail inválido.");
    expect(await prisma().atividade.count()).toBe(0);
  });

  it("e-mail que não existe: recusado", async () => {
    expect(await falhaDe(servico.recuperarAdmin({ email: "ninguem@exemplo.com" }))).toBeInstanceOf(ErroDeInstalacao);
  });

  it("e-mail fora do ar: o comando falha, sem mostrar o link", async () => {
    const admin = await criarUsuarioNoBanco(prisma(), { papel: "admin", senhaHash: HASH_DE_SENHA });
    montar({ enviar: () => Promise.reject(new Error("fora do ar")) });

    const erro = await falhaDe(servico.recuperarAdmin({ email: admin.email ?? "" }));

    expect(erro).toBeInstanceOf(ErroDeInstalacao);
    expect((erro as Error).message).not.toMatch(/token|redefinir-senha/i);
  });
});

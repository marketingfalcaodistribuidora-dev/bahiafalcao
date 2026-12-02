// Cada ação grava a linha certa em `atividade`, pelo HTTP e com o PostgreSQL real (spec 002, T014; CA7.7; RN25):
// quem (a pessoa logada, ou a própria pessoa no login, no aceite e na redefinição), quando (o relógio da API), o
// quê, sobre quem (nas ações sobre usuários) e o IP, sem nome, e-mail, senha, token nem link. A falha de login de
// um e-mail desconhecido vai só para o log de segurança. Os comandos de instalação (`usuario_id` nulo) estão em
// tests/integration/instalacao/instalacao.test.ts.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { emitirToken } from "../../../src/modules/auth/tokens.js";
import {
  BASE,
  NOVA_SENHA,
  ORIGEM,
  SENHA,
  montarAppDeAcesso,
  type AppDeAcesso,
  type SessaoDeTeste,
} from "../../apoio/app-de-acesso.js";
import { AGORA_DE_TESTE, criarUsuarioNoBanco } from "../../apoio/fabricas.js";

const IP = "203.0.113.50";
const HORA = 60 * 60 * 1000;

let api: AppDeAcesso;
let admin: SessaoDeTeste;
const prisma = () => api.banco.administracao;

beforeAll(async () => {
  api = await montarAppDeAcesso();
  admin = await api.entrarComo("admin");
});
afterAll(() => api.fechar());

const pedir = (sessao: SessaoDeTeste | null, method: "POST" | "PUT" | "DELETE", url: string, payload?: object) =>
  api.app.inject({
    method,
    url: `${BASE}${url}`,
    remoteAddress: IP,
    headers: sessao ? sessao.cabecalhos : { origin: ORIGEM },
    ...(payload !== undefined && { payload }),
  });

/** As linhas de `atividade` com a ação, do jeito que o banco as guarda (depois de esvaziar as filas). */
async function linhas(acao: string, filtro: { usuarioId?: string; alvoId?: string } = {}) {
  await api.app.filasDeTarefas.esvaziar(5000);
  return prisma().atividade.findMany({ where: { acao, ...filtro } });
}

/** A linha guarda algo que não devia (nome, e-mail, senha, token ou link)? */
function dadosSensiveisEm(linha: object, sensiveis: (string | null)[]): string[] {
  const texto = JSON.stringify(linha);
  return [...sensiveis, SENHA, NOVA_SENHA, "#token=", "@"].filter(
    (valor): valor is string => valor !== null && texto.includes(valor),
  );
}

async function linkDe(usuarioId: string, tipo: "convite" | "redefinir_senha") {
  const { token } = await prisma().$transaction((tx) =>
    emitirToken(tx, { usuarioId, tipo, validadeMs: HORA, agora: AGORA_DE_TESTE }),
  );
  return token;
}

describe("login, aceite e redefinição: a própria pessoa (CA7.7)", () => {
  it("login certo grava `login` com a pessoa, o IP e a hora, sem dado pessoal", async () => {
    const pessoa = await criarUsuarioNoBanco(prisma(), { senhaHash: api.hashDaSenha });

    await pedir(null, "POST", "/login", { email: pessoa.email, senha: SENHA });

    const [linha, ...outras] = await linhas("login", { usuarioId: pessoa.id });
    expect(outras).toEqual([]);
    expect(linha).toMatchObject({ usuarioId: pessoa.id, ip: IP, criadoEm: AGORA_DE_TESTE });
    expect(dadosSensiveisEm(linha ?? {}, [pessoa.nome, pessoa.email])).toEqual([]);
  });

  it("senha errada de conta que existe grava `login_falha`; cinco erros, UMA linha `conta_bloqueada`", async () => {
    const pessoa = await criarUsuarioNoBanco(prisma(), { senhaHash: api.hashDaSenha });

    for (let vez = 0; vez < 7; vez++) await pedir(null, "POST", "/login", { email: pessoa.email, senha: "Errada-1x" });

    expect(await linhas("login_falha", { usuarioId: pessoa.id })).toHaveLength(5);
    const bloqueios = await linhas("conta_bloqueada", { usuarioId: pessoa.id });
    expect(bloqueios).toHaveLength(1);
    expect(bloqueios[0]).toMatchObject({ ip: IP });
  });

  it("senha errada de e-mail desconhecido: nenhuma linha em `atividade`, só o log de segurança", async () => {
    const antes = await prisma().atividade.count();

    await pedir(null, "POST", "/login", { email: "desconhecido.da.atividade@exemplo.com", senha: "Errada-1x" });

    expect(await prisma().atividade.count()).toBe(antes);
    expect(api.log()).toContain('"evento":"login_falhou"');
  });

  it("aceitar o convite grava `convite_aceito`; redefinir a senha grava `senha_redefinida`", async () => {
    const convidada = await criarUsuarioNoBanco(prisma(), { situacao: "convidado" });
    const ativa = await criarUsuarioNoBanco(prisma(), { senhaHash: api.hashDaSenha });

    await pedir(null, "POST", "/aceitar-convite", { token: await linkDe(convidada.id, "convite"), senha: NOVA_SENHA });
    await pedir(null, "POST", "/redefinir-senha", {
      token: await linkDe(ativa.id, "redefinir_senha"),
      senha: NOVA_SENHA,
    });

    expect(await linhas("convite_aceito", { usuarioId: convidada.id })).toEqual([
      expect.objectContaining({ ip: IP, criadoEm: AGORA_DE_TESTE }),
    ]);
    expect(await linhas("senha_redefinida", { usuarioId: ativa.id })).toEqual([
      expect.objectContaining({ ip: IP, criadoEm: AGORA_DE_TESTE }),
    ]);
  });
});

describe("Minha conta (CA7.7)", () => {
  it("trocar o nome, a senha e o e-mail grava `nome_alterado`, `senha_alterada`, `troca_email_pedida` e `troca_email_confirmada`", async () => {
    const quem = await api.entrarComo("editor");

    await pedir(quem, "PUT", "/minha-conta", { nome: "Nome Que Nao Vai Para O Registro" });
    await pedir(quem, "PUT", "/minha-conta/senha", { senhaAtual: SENHA, senhaNova: NOVA_SENHA });
    await pedir(quem, "PUT", "/minha-conta", { emailNovo: "novo.da.atividade@exemplo.com", senhaAtual: NOVA_SENHA });
    await api.app.filasDeTarefas.esvaziar(5000);
    const mensagem = api.email.enviadas.findLast((m) => m.para === "novo.da.atividade@exemplo.com");
    const token = /#token=([A-Za-z0-9_-]{43})/.exec(mensagem?.texto ?? "")?.[1] ?? "";
    await pedir(null, "POST", "/confirmar-troca-email", { token });

    for (const acao of ["nome_alterado", "senha_alterada", "troca_email_pedida", "troca_email_confirmada"]) {
      const registradas = await linhas(acao, { usuarioId: quem.usuarioId });
      expect(registradas, acao).toEqual([expect.objectContaining({ ip: IP, criadoEm: AGORA_DE_TESTE })]);
      expect(dadosSensiveisEm(registradas[0] ?? {}, ["Nome Que Nao Vai", quem.email, token])).toEqual([]);
    }
  });
});

describe("ações sobre usuários: quem agiu e sobre quem (CA7.7)", () => {
  it("convidar e reenviar gravam o envio e a exibição do link, sem o link", async () => {
    const convite = await pedir(admin, "POST", "/usuarios", {
      nome: "Convidada Da Atividade",
      email: "convidada.da.atividade@exemplo.com",
      papel: "editor",
    });
    const {
      usuario,
      convite: { link },
    } = convite.json<{ usuario: { id: string }; convite: { link: string } }>();
    await pedir(admin, "POST", `/usuarios/${usuario.id}/reenviar-convite`);

    const doAlvo = { usuarioId: admin.usuarioId, alvoId: usuario.id };
    expect(await linhas("convite_enviado", doAlvo)).toEqual([
      expect.objectContaining({ alvoTipo: "usuario", ip: IP, resumo: JSON.stringify({ papel: "editor" }) }),
    ]);
    expect(await linhas("convite_reenviado", doAlvo)).toHaveLength(1);
    const exibicoes = await linhas("convite_link_exibido", doAlvo);
    expect(exibicoes).toHaveLength(2);
    expect(dadosSensiveisEm(exibicoes, ["Convidada Da Atividade", link.split("#token=")[1] ?? "x"])).toEqual([]);
  });

  it("editar, desativar, reativar, desbloquear (com link) e excluir gravam cada um a sua linha", async () => {
    const alvo = await criarUsuarioNoBanco(prisma(), { senhaHash: api.hashDaSenha });

    await pedir(admin, "PUT", `/usuarios/${alvo.id}`, { papel: "admin" });
    await pedir(admin, "POST", `/usuarios/${alvo.id}/desativar`);
    await pedir(admin, "POST", `/usuarios/${alvo.id}/reativar`);
    await pedir(admin, "POST", `/usuarios/${alvo.id}/desbloquear`, { enviarLinkDeSenha: true });
    await pedir(admin, "DELETE", `/usuarios/${alvo.id}`, { confirmacao: "EXCLUIR" });

    const doAlvo = { usuarioId: admin.usuarioId, alvoId: alvo.id };
    const esperado = (resumo: object | null): unknown[] => [
      expect.objectContaining({
        alvoTipo: "usuario",
        ip: IP,
        criadoEm: AGORA_DE_TESTE,
        resumo: resumo && JSON.stringify(resumo),
      }),
    ];
    expect(await linhas("usuario_editado", doAlvo)).toEqual(esperado({ campos: "papel", papel: "admin" }));
    expect(await linhas("usuario_desativado", doAlvo)).toEqual(esperado(null));
    expect(await linhas("usuario_reativado", doAlvo)).toEqual(esperado(null));
    expect(await linhas("usuario_desbloqueado", doAlvo)).toEqual(esperado({ comLink: true }));
    expect(await linhas("link_de_senha_enviado", doAlvo)).toEqual(esperado(null));
    expect(await linhas("usuario_excluido", doAlvo)).toEqual(esperado(null));
    const todas = await prisma().atividade.findMany({ where: { alvoId: alvo.id } });
    expect(dadosSensiveisEm(todas, [alvo.nome, alvo.email])).toEqual([]);
  });
});

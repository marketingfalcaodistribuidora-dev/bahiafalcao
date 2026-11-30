// Gestão de usuários no PostgreSQL real (spec 002, T011; RN3 a RN11; CA1.7 a CA1.12b, CA1.15, CA2.2 a
// CA2.4, CA2.7, CA2.10, CA3.8, CA4.1, CA4.4, CA4.9, CA5.6, CA5.11, CA6.1): convidar, reenviar, listar,
// editar, desativar, reativar, desbloquear e excluir. As proteções (a si mesmo, o último Administrador)
// valem também com pedidos ao mesmo tempo, pela trava de transação dos administradores.
import { Writable } from "node:stream";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { criarSessao } from "../../../src/modules/auth/sessoes.js";
import { emitirToken, hashDoToken } from "../../../src/modules/auth/tokens.js";
import type { EmailSender } from "../../../src/modules/email/email.js";
import { FilaDeTarefas } from "../../../src/modules/email/fila-de-tarefas.js";
import { EmailDeMemoria } from "../../../src/modules/email/memoria.js";
import { ligacoesDaAdmin } from "../../../src/modules/email/modelos.js";
import { criarLogDeSeguranca } from "../../../src/modules/seguranca/seguranca.js";
import { criarServicoDeUsuarios, type ServicoDeUsuarios } from "../../../src/modules/usuarios/servico.js";
import { mascarar } from "../../../src/plugins/logs.js";
import { criarBanco, type Banco } from "../../../src/shared/banco.js";
import {
  ErroAcaoNaoPermitida,
  ErroDeConflito,
  ErroDeValidacao,
  ErroMuitasRequisicoes,
  ErroNaoEncontrado,
} from "../../../src/shared/erros.js";
import { configuracaoDeTeste } from "../../unit/app/apoio-app.js";
import { criarBancoDoArquivo, type BancoDoArquivo } from "../../apoio/banco.js";
import { AGORA_DE_TESTE, criarUsuarioNoBanco } from "../../apoio/fabricas.js";

const MINUTO = 60 * 1000;
const HORA = 60 * MINUTO;
const DIA = 24 * HORA;
const HASH_DE_SENHA =
  "$argon2id$v=19$m=65536,t=3,p=1$c2FsdGVzYWx0c2FsdHNhbHQ$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaGhhc2g";

let doArquivo: BancoDoArquivo;
let banco: Banco;
let agora = AGORA_DE_TESTE.getTime();
let email: EmailDeMemoria;
let filaDeEnvio: FilaDeTarefas;
let servico: ServicoDeUsuarios;
let logDeSeguranca: string[];
const prisma = () => banco.administracao;
const relogio = { agora: () => agora };

function montar(ajustes: { email?: EmailSender; limiteEmailsPorHora?: number } = {}) {
  email = new EmailDeMemoria();
  filaDeEnvio = new FilaDeTarefas({
    concorrencia: 5,
    maximoPorFaixa: { avisos: 100, esqueci: 20 },
    relogio: () => agora,
  });
  logDeSeguranca = [];
  const destino = new Writable({
    write(pedaco: Buffer, _codificacao, pronto) {
      logDeSeguranca.push(pedaco.toString("utf8"));
      pronto();
    },
  });
  const logger = pino({ level: "info", formatters: { log: (o) => mascarar(o) as Record<string, unknown> } }, destino);
  const base = configuracaoDeTeste().acesso;
  servico = criarServicoDeUsuarios({
    banco: prisma(),
    relogio,
    configuracao: { ...base, limiteEmailsPorHora: ajustes.limiteEmailsPorHora ?? base.limiteEmailsPorHora },
    email: ajustes.email ?? email,
    ligacoes: ligacoesDaAdmin(base.urlDaAdmin),
    seguranca: criarLogDeSeguranca(logger),
    filaDeEnvio,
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
beforeEach(() => {
  agora = AGORA_DE_TESTE.getTime();
  montar();
});

const falhaDe = (promessa: Promise<unknown>) =>
  promessa.then(
    () => null,
    (erro: unknown) => erro,
  );
const admin = (ajustes: Parameters<typeof criarUsuarioNoBanco>[1] = {}) =>
  criarUsuarioNoBanco(prisma(), { papel: "admin", senhaHash: HASH_DE_SENHA, ...ajustes });
const editor = (ajustes: Parameters<typeof criarUsuarioNoBanco>[1] = {}) =>
  criarUsuarioNoBanco(prisma(), { papel: "editor", senhaHash: HASH_DE_SENHA, ...ajustes });
const sessaoDe = (usuarioId: string) =>
  prisma().$transaction((tx) =>
    criarSessao(tx, {
      usuarioId,
      lembrar: false,
      userAgent: undefined,
      ip: undefined,
      agora: new Date(agora),
      configuracao: configuracaoDeTeste().acesso.sessao,
    }),
  );
const tokenDe = (usuarioId: string, tipo: "convite" | "redefinir_senha" | "trocar_email") =>
  prisma().$transaction((tx) =>
    emitirToken(tx, {
      usuarioId,
      tipo,
      validadeMs: HORA,
      agora: new Date(agora),
      ...(tipo === "trocar_email" && { emailNovo: "novo-do-excluido@exemplo.com" }),
    }),
  );
let convites = 0;
const pedidoDeConvite = (
  por: string,
  ajustes: Partial<{ nome: string; email: string; papel: "admin" | "editor" }> = {},
) => ({
  nome: "Ana Souza",
  email: `convidada${String((convites += 1))}@exemplo.com`,
  papel: "editor" as const,
  por,
  ip: "203.0.113.7",
  ...ajustes,
});

describe("convidar (CA1.7, CA2.2, CA2.3, CA4.4, CA6.1)", () => {
  it("cria o usuário com convite pendente, manda o e-mail e devolve o link só nesta resposta", async () => {
    const quem = await admin();

    const { usuario, convite } = await servico.convidar(
      pedidoDeConvite(quem.id, { nome: "Ana Souza", email: "  Ana.Souza@Exemplo.COM " }),
    );

    expect(usuario).toMatchObject({
      nome: "Ana Souza",
      email: "ana.souza@exemplo.com",
      papel: "editor",
      situacao: "convite_pendente",
    });
    const linha = await prisma().usuario.findUniqueOrThrow({ where: { id: usuario.id } });
    expect(linha).toMatchObject({ situacao: "convidado", senhaHash: null, convidadoPor: quem.id });
    expect(convite.emailEnviado).toBe(true);
    expect(convite.link).toMatch(/\/primeiro-acesso#token=[A-Za-z0-9_-]{43}$/);
    expect(email.enviadas).toHaveLength(1);
    expect(email.enviadas[0]).toMatchObject({
      para: "ana.souza@exemplo.com",
      assunto: "Seu convite para a administração do catálogo Falcão",
    });
    expect(email.enviadas[0]?.texto).toContain(convite.link);
  });

  it("guarda só o hash do link, e grava `convite_enviado` e `convite_link_exibido` sem nome, e-mail nem link", async () => {
    const quem = await admin();

    const { usuario, convite } = await servico.convidar(pedidoDeConvite(quem.id));

    const token = convite.link.split("#token=")[1] ?? "";
    const guardado = await prisma().token.findFirstOrThrow({ where: { usuarioId: usuario.id, tipo: "convite" } });
    expect(guardado.hash).toBe(hashDoToken(token));
    expect(guardado.expiraEm.getTime() - guardado.criadoEm.getTime()).toBe(7 * DIA);
    const atividades = await prisma().atividade.findMany({ where: { usuarioId: quem.id, alvoId: usuario.id } });
    expect(atividades.map((a) => a.acao).sort()).toEqual(["convite_enviado", "convite_link_exibido"]);
    const texto = JSON.stringify(atividades);
    for (const segredo of [token, usuario.email, usuario.nome]) expect(texto).not.toContain(segredo);
    expect(atividades.every((a) => a.ip === "203.0.113.7")).toBe(true);
  });

  it("e-mail repetido, inclusive de desativado: ErroDeConflito apontando o campo email", async () => {
    const quem = await admin();
    const desativado = await editor({ situacao: "desativado" });

    const erro = await falhaDe(
      servico.convidar(pedidoDeConvite(quem.id, { email: (desativado.email ?? "").toUpperCase() })),
    );

    expect(erro).toBeInstanceOf(ErroDeConflito);
    expect((erro as ErroDeConflito).campos).toHaveProperty("email");
    expect(email.enviadas).toHaveLength(0);
  });

  it("dois convites ao mesmo tempo para o mesmo e-mail: um nasce e o outro recebe conflito", async () => {
    const quem = await admin();
    const pedido = pedidoDeConvite(quem.id, { email: "mesmo@exemplo.com" });

    const resultados = await Promise.all([falhaDe(servico.convidar(pedido)), falhaDe(servico.convidar(pedido))]);

    expect(resultados.filter((r) => r === null)).toHaveLength(1);
    expect(resultados.filter((r) => r instanceof ErroDeConflito)).toHaveLength(1);
    expect(await prisma().usuario.count({ where: { email: "mesmo@exemplo.com" } })).toBe(1);
    expect(email.enviadas).toHaveLength(1);
  });

  it("e-mail fora do ar: o usuário nasce com convite pendente e a resposta avisa que o e-mail não saiu, com o link (CA6.1)", async () => {
    montar({ email: { enviar: () => Promise.reject(new Error("fora do ar")) } });
    const quem = await admin();

    const { usuario, convite } = await servico.convidar(pedidoDeConvite(quem.id));

    expect(convite.emailEnviado).toBe(false);
    expect(convite.link).toMatch(/#token=/);
    expect(await prisma().usuario.count({ where: { id: usuario.id, situacao: "convidado" } })).toBe(1);
    expect(logDeSeguranca.join("")).toContain("email_falhou");
  });

  it("teto de e-mails por hora (convite, reenvio): passou, 429 e nenhum e-mail sai (CA5.11)", async () => {
    montar({ limiteEmailsPorHora: 2 });
    const quem = await admin();
    await servico.convidar(pedidoDeConvite(quem.id));
    await servico.convidar(pedidoDeConvite(quem.id));

    const erro = await falhaDe(servico.convidar(pedidoDeConvite(quem.id)));

    expect(erro).toBeInstanceOf(ErroMuitasRequisicoes);
    expect(email.enviadas).toHaveLength(2);
    agora += HORA + 1;
    expect(await falhaDe(servico.convidar(pedidoDeConvite(quem.id)))).toBeNull();
  });

  it("o teto vale por quem convida, e vários convites ao mesmo tempo não o ultrapassam", async () => {
    montar({ limiteEmailsPorHora: 3 });
    const quem = await admin();
    const outro = await admin();

    const resultados = await Promise.all(
      Array.from({ length: 6 }, () => falhaDe(servico.convidar(pedidoDeConvite(quem.id)))),
    );
    const doOutro = await falhaDe(servico.convidar(pedidoDeConvite(outro.id)));

    expect(resultados.filter((r) => r === null)).toHaveLength(3);
    expect(resultados.filter((r) => r instanceof ErroMuitasRequisicoes)).toHaveLength(3);
    expect(doOutro).toBeNull();
  });
});

describe("reenviar convite (CA1.8)", () => {
  it("cria um link novo e o anterior deixa de valer; grava `convite_reenviado`", async () => {
    const quem = await admin();
    const { usuario, convite } = await servico.convidar(pedidoDeConvite(quem.id));
    const antigo = convite.link.split("#token=")[1] ?? "";

    const { convite: novo } = await servico.reenviarConvite({ id: usuario.id, por: quem.id, ip: "203.0.113.7" });

    expect(novo.link).not.toBe(convite.link);
    expect(novo.emailEnviado).toBe(true);
    const vivos = await prisma().token.findMany({
      where: { usuarioId: usuario.id, usadoEm: null, invalidadoEm: null },
    });
    expect(vivos).toHaveLength(1);
    expect(vivos[0]?.hash).toBe(hashDoToken(novo.link.split("#token=")[1] ?? ""));
    expect(vivos[0]?.hash).not.toBe(hashDoToken(antigo));
    expect(await prisma().atividade.count({ where: { alvoId: usuario.id, acao: "convite_reenviado" } })).toBe(1);
    expect(email.enviadas).toHaveLength(2);
  });

  it("serve também para o convite vencido", async () => {
    const quem = await admin();
    const { usuario } = await servico.convidar(pedidoDeConvite(quem.id));
    agora += 8 * DIA;

    const { convite } = await servico.reenviarConvite({ id: usuario.id, por: quem.id, ip: undefined });

    expect(convite.link).toMatch(/#token=/);
  });

  it("quem já tem senha (ativo) não recebe convite: ação não permitida; excluído e inexistente: 404", async () => {
    const quem = await admin();
    const ativo = await editor();
    const excluido = await editor();
    await servico.excluir({ id: excluido.id, por: quem.id, confirmacao: "EXCLUIR", ip: undefined });

    expect(await falhaDe(servico.reenviarConvite({ id: ativo.id, por: quem.id, ip: undefined }))).toBeInstanceOf(
      ErroAcaoNaoPermitida,
    );
    expect(await falhaDe(servico.reenviarConvite({ id: excluido.id, por: quem.id, ip: undefined }))).toBeInstanceOf(
      ErroNaoEncontrado,
    );
    expect(
      await falhaDe(
        servico.reenviarConvite({ id: "00000000-0000-4000-8000-000000000000", por: quem.id, ip: undefined }),
      ),
    ).toBeInstanceOf(ErroNaoEncontrado);
  });

  it("conta no teto de e-mails por hora", async () => {
    montar({ limiteEmailsPorHora: 2 });
    const quem = await admin();
    const { usuario } = await servico.convidar(pedidoDeConvite(quem.id));
    await servico.reenviarConvite({ id: usuario.id, por: quem.id, ip: undefined });

    expect(await falhaDe(servico.reenviarConvite({ id: usuario.id, por: quem.id, ip: undefined }))).toBeInstanceOf(
      ErroMuitasRequisicoes,
    );
  });
});

describe("listar (CA1.15, CA2.10, CA5.6)", () => {
  async function dezenasDePessoas(total: number) {
    const quem = await admin();
    for (let i = 0; i < total; i++) {
      await criarUsuarioNoBanco(prisma(), {
        criadoEm: new Date(AGORA_DE_TESTE.getTime() + i * 1000),
        senhaHash: HASH_DE_SENHA,
      });
    }
    return quem;
  }

  it("pagina de 25 em 25, com o total, em ordem estável, e a página fora do fim vem vazia", async () => {
    await dezenasDePessoas(30);

    const primeira = await servico.listar({ pagina: 1 });
    const paginas = Math.ceil(primeira.total / 25);
    const todas = [];
    for (let pagina = 1; pagina <= paginas; pagina++) todas.push(...(await servico.listar({ pagina })).itens);
    const alem = await servico.listar({ pagina: 1000 });

    expect(primeira.itens).toHaveLength(25);
    expect(primeira.pagina).toBe(1);
    expect(primeira.total).toBeGreaterThanOrEqual(31);
    expect(todas).toHaveLength(primeira.total);
    expect(new Set(todas.map((u) => u.id)).size).toBe(primeira.total);
    expect(alem.itens).toEqual([]);
    expect(alem.total).toBe(primeira.total);
  });

  it("filtra por situação: convite pendente, convite expirado, ativo, bloqueado e desativado", async () => {
    const quem = await admin();
    const { usuario: pendente } = await servico.convidar(pedidoDeConvite(quem.id));
    const { usuario: expirado } = await servico.convidar(pedidoDeConvite(quem.id));
    await prisma().token.updateMany({
      where: { usuarioId: expirado.id },
      data: { criadoEm: new Date(agora - 3 * DIA), expiraEm: new Date(agora - DIA) },
    });
    const ativo = await editor();
    const bloqueado = await editor({ tentativasFalhas: 5, bloqueadoAte: new Date(agora + 10 * MINUTO) });
    const desativado = await editor({ situacao: "desativado" });

    const ids = async (situacao: Parameters<ServicoDeUsuarios["listar"]>[0]["situacao"]) =>
      (await servico.listar({ pagina: 1, ...(situacao && { situacao }) })).itens.map((u) => u.id);

    expect(await ids("convite_pendente")).toContain(pendente.id);
    expect(await ids("convite_pendente")).not.toContain(expirado.id);
    expect(await ids("convite_expirado")).toContain(expirado.id);
    expect(await ids("convite_expirado")).not.toContain(pendente.id);
    expect(await ids("ativo")).toContain(ativo.id);
    expect(await ids("ativo")).not.toContain(bloqueado.id);
    expect(await ids("bloqueado")).toContain(bloqueado.id);
    expect(await ids("desativado")).toContain(desativado.id);
    expect(await ids("desativado")).not.toContain(ativo.id);
  });

  it("'convite expirado' continua certo depois da limpeza dos links vencidos", async () => {
    const quem = await admin();
    const { usuario } = await servico.convidar(pedidoDeConvite(quem.id));
    await prisma().token.deleteMany({ where: { usuarioId: usuario.id } });

    const expirados = (await servico.listar({ pagina: 1, situacao: "convite_expirado" })).itens.map((u) => u.id);

    expect(expirados).toContain(usuario.id);
  });

  it("não lista excluídos, nem os conta, e nunca devolve campo interno", async () => {
    const quem = await admin();
    const alvo = await editor();
    const antes = await servico.listar({ pagina: 1 });
    await servico.excluir({ id: alvo.id, por: quem.id, confirmacao: "EXCLUIR", ip: undefined });

    const depois = await servico.listar({ pagina: 1 });

    expect(depois.itens.map((u) => u.id)).not.toContain(alvo.id);
    expect(depois.total).toBe(antes.total - 1);
    expect(Object.keys(depois.itens[0] ?? {}).sort()).toEqual(
      ["criadoEm", "email", "id", "nome", "papel", "situacao", "ultimoAcesso"].sort(),
    );
  });
});

describe("editar (CA1.9, CA3.8)", () => {
  it("muda nome e papel de outra pessoa, e a mudança vale na hora", async () => {
    const quem = await admin();
    const alvo = await editor();

    const { usuario } = await servico.editar({
      id: alvo.id,
      por: quem.id,
      nome: "Nome Novo",
      papel: "admin",
      ip: "203.0.113.7",
    });

    expect(usuario).toMatchObject({ nome: "Nome Novo", papel: "admin" });
    const linha = await prisma().usuario.findUniqueOrThrow({ where: { id: alvo.id } });
    expect(linha).toMatchObject({ nome: "Nome Novo", papel: "admin" });
    expect(await prisma().atividade.count({ where: { alvoId: alvo.id, acao: "usuario_editado" } })).toBe(1);
  });

  it("editar quem tem convite ainda válido devolve a situação convite_pendente", async () => {
    const quem = await admin();
    const { usuario: convidada } = await servico.convidar(pedidoDeConvite(quem.id));

    const { usuario } = await servico.editar({ id: convidada.id, por: quem.id, nome: "Nome Corrigido", ip: undefined });

    expect(usuario.situacao).toBe("convite_pendente");
  });

  it("editar quem tem convite vencido devolve a situação convite_expirado", async () => {
    const quem = await admin();
    const { usuario: convidada } = await servico.convidar(pedidoDeConvite(quem.id));
    agora += 8 * DIA;

    const { usuario } = await servico.editar({ id: convidada.id, por: quem.id, nome: "Nome Corrigido", ip: undefined });

    expect(usuario.situacao).toBe("convite_expirado");
  });

  it("ninguém rebaixa a si mesmo (mas pode mudar o próprio nome)", async () => {
    const quem = await admin();

    const rebaixar = await falhaDe(servico.editar({ id: quem.id, por: quem.id, papel: "editor", ip: undefined }));
    const renomear = await servico.editar({ id: quem.id, por: quem.id, nome: "Outro Nome", ip: undefined });

    expect(rebaixar).toBeInstanceOf(ErroAcaoNaoPermitida);
    expect(renomear.usuario.nome).toBe("Outro Nome");
    expect((await prisma().usuario.findUniqueOrThrow({ where: { id: quem.id } })).papel).toBe("admin");
  });

  it("excluído e inexistente: 404", async () => {
    const quem = await admin();
    const alvo = await editor();
    await servico.excluir({ id: alvo.id, por: quem.id, confirmacao: "EXCLUIR", ip: undefined });

    expect(await falhaDe(servico.editar({ id: alvo.id, por: quem.id, nome: "X Y", ip: undefined }))).toBeInstanceOf(
      ErroNaoEncontrado,
    );
  });

  it("dois Administradores se rebaixando ao mesmo tempo: sobra pelo menos um (CA4.1)", async () => {
    for (let rodada = 0; rodada < 10; rodada++) {
      const a = await admin();
      const b = await admin();
      await prisma().usuario.updateMany({
        where: { papel: "admin", id: { notIn: [a.id, b.id] } },
        data: { papel: "editor" },
      });

      const [ra, rb] = await Promise.all([
        falhaDe(servico.editar({ id: b.id, por: a.id, papel: "editor", ip: undefined })),
        falhaDe(servico.editar({ id: a.id, por: b.id, papel: "editor", ip: undefined })),
      ]);

      const restantes = await prisma().usuario.count({ where: { papel: "admin", situacao: "ativo" } });
      expect(restantes).toBeGreaterThanOrEqual(1);
      expect([ra, rb].filter((r) => r === null).length).toBeGreaterThanOrEqual(1);
    }
  }, 60_000);
});

describe("desativar e reativar (CA1.10, CA3.8, CA4.1, CA4.9)", () => {
  it("desativa: a pessoa não entra, as sessões e os links pendentes caem na hora", async () => {
    const quem = await admin();
    const alvo = await editor();
    const sessao = await sessaoDe(alvo.id);
    await tokenDe(alvo.id, "redefinir_senha");

    const { usuario } = await servico.desativar({ id: alvo.id, por: quem.id, ip: "203.0.113.7" });

    expect(usuario.situacao).toBe("desativado");
    expect(await prisma().sessao.count({ where: { id: sessao.sessao.id } })).toBe(0);
    expect(await prisma().token.count({ where: { usuarioId: alvo.id, usadoEm: null, invalidadoEm: null } })).toBe(0);
    expect(await prisma().atividade.count({ where: { alvoId: alvo.id, acao: "usuario_desativado" } })).toBe(1);
  });

  it("reativar volta a permitir a entrada e apaga as sessões", async () => {
    const quem = await admin();
    const alvo = await editor({ situacao: "desativado", tentativasFalhas: 3 });
    await sessaoDe(alvo.id);

    const { usuario } = await servico.reativar({ id: alvo.id, por: quem.id, ip: undefined });

    expect(usuario.situacao).toBe("ativo");
    expect(await prisma().sessao.count({ where: { usuarioId: alvo.id } })).toBe(0);
    expect(await prisma().atividade.count({ where: { alvoId: alvo.id, acao: "usuario_reativado" } })).toBe(1);
  });

  it("só se desativa quem está ativo e só se reativa quem está desativado", async () => {
    const quem = await admin();
    const convidado = await criarUsuarioNoBanco(prisma(), { situacao: "convidado" });
    const ativo = await editor();
    const desativado = await editor({ situacao: "desativado" });

    expect(await falhaDe(servico.desativar({ id: convidado.id, por: quem.id, ip: undefined }))).toBeInstanceOf(
      ErroAcaoNaoPermitida,
    );
    expect(await falhaDe(servico.desativar({ id: desativado.id, por: quem.id, ip: undefined }))).toBeInstanceOf(
      ErroAcaoNaoPermitida,
    );
    expect(await falhaDe(servico.reativar({ id: ativo.id, por: quem.id, ip: undefined }))).toBeInstanceOf(
      ErroAcaoNaoPermitida,
    );
  });

  it("ninguém desativa a si mesmo", async () => {
    const quem = await admin();

    expect(await falhaDe(servico.desativar({ id: quem.id, por: quem.id, ip: undefined }))).toBeInstanceOf(
      ErroAcaoNaoPermitida,
    );
    expect((await prisma().usuario.findUniqueOrThrow({ where: { id: quem.id } })).situacao).toBe("ativo");
  });

  it("dois Administradores desativando um ao outro ao mesmo tempo: sobra pelo menos um ativo (CA4.1, 10 rodadas)", async () => {
    for (let rodada = 0; rodada < 10; rodada++) {
      await prisma().usuario.updateMany({ where: { papel: "admin", situacao: "ativo" }, data: { papel: "editor" } });
      const a = await admin();
      const b = await admin();

      const [ra, rb] = await Promise.all([
        falhaDe(servico.desativar({ id: b.id, por: a.id, ip: undefined })),
        falhaDe(servico.desativar({ id: a.id, por: b.id, ip: undefined })),
      ]);

      expect(await prisma().usuario.count({ where: { papel: "admin", situacao: "ativo" } })).toBeGreaterThanOrEqual(1);
      const recusados = [ra, rb].filter((r) => r instanceof ErroAcaoNaoPermitida);
      expect(recusados.length).toBeGreaterThanOrEqual(1);
    }
  }, 60_000);

  it("seis desativações ao mesmo tempo terminam sem 503, mesmo com só 5 conexões (CA4.9)", async () => {
    const quem = await admin();
    const alvos = await Promise.all(Array.from({ length: 6 }, () => editor()));

    const resultados = await Promise.all(
      alvos.map((alvo) => falhaDe(servico.desativar({ id: alvo.id, por: quem.id, ip: undefined }))),
    );

    expect(resultados).toEqual([null, null, null, null, null, null]);
    expect(
      await prisma().usuario.count({ where: { id: { in: alvos.map((a) => a.id) }, situacao: "desativado" } }),
    ).toBe(6);
  });
});

describe("desbloquear (CA1.11)", () => {
  it("zera a contagem e a pausa, sem mandar e-mail por padrão", async () => {
    const quem = await admin();
    const alvo = await editor({
      tentativasFalhas: 5,
      primeiraFalhaEm: new Date(agora),
      bloqueadoAte: new Date(agora + 15 * MINUTO),
    });

    const { usuario } = await servico.desbloquear({
      id: alvo.id,
      por: quem.id,
      enviarLinkDeSenha: false,
      ip: undefined,
    });

    expect(usuario.situacao).toBe("ativo");
    expect(await prisma().usuario.findUniqueOrThrow({ where: { id: alvo.id } })).toMatchObject({
      tentativasFalhas: 0,
      primeiraFalhaEm: null,
      bloqueadoAte: null,
    });
    await filaDeEnvio.esvaziar(5000);
    expect(email.enviadas).toHaveLength(0);
    expect(await prisma().atividade.count({ where: { alvoId: alvo.id, acao: "usuario_desbloqueado" } })).toBe(1);
  });

  it("com `enviarLinkDeSenha`, manda o link de redefinição por e-mail (e não o devolve na resposta)", async () => {
    const quem = await admin();
    const alvo = await editor({ tentativasFalhas: 5, bloqueadoAte: new Date(agora + 15 * MINUTO) });

    const resposta = await servico.desbloquear({ id: alvo.id, por: quem.id, enviarLinkDeSenha: true, ip: undefined });
    await filaDeEnvio.esvaziar(5000);

    expect(JSON.stringify(resposta)).not.toMatch(/#token=/);
    expect(email.enviadas).toHaveLength(1);
    expect(email.enviadas[0]).toMatchObject({
      para: alvo.email,
      assunto: "Redefinição de senha da administração Falcão",
    });
    expect(email.enviadas[0]?.texto).toMatch(/redefinir-senha#token=[A-Za-z0-9_-]{43}/);
  });

  it("com `enviarLinkDeSenha`, conta no teto de e-mails por hora de quem desbloqueia (CA5.11)", async () => {
    montar({ limiteEmailsPorHora: 2 });
    const quem = await admin();
    const alvo = await editor();
    await servico.desbloquear({ id: alvo.id, por: quem.id, enviarLinkDeSenha: true, ip: undefined });
    await servico.desbloquear({ id: alvo.id, por: quem.id, enviarLinkDeSenha: true, ip: undefined });
    await filaDeEnvio.esvaziar(5000);

    const erro = await falhaDe(
      servico.desbloquear({ id: alvo.id, por: quem.id, enviarLinkDeSenha: true, ip: undefined }),
    );
    await filaDeEnvio.esvaziar(5000);

    expect(erro).toBeInstanceOf(ErroMuitasRequisicoes);
    expect(email.enviadas).toHaveLength(2);
    expect(await prisma().atividade.count({ where: { usuarioId: quem.id, acao: "link_de_senha_enviado" } })).toBe(2);
  });

  it("sem `enviarLinkDeSenha`, o desbloqueio não conta no teto de e-mails", async () => {
    montar({ limiteEmailsPorHora: 1 });
    const quem = await admin();
    const alvo = await editor();
    await servico.convidar(pedidoDeConvite(quem.id));

    const erro = await falhaDe(
      servico.desbloquear({ id: alvo.id, por: quem.id, enviarLinkDeSenha: false, ip: undefined }),
    );

    expect(erro).toBeNull();
  });

  it("só uma conta ativa se desbloqueia; excluída é 404", async () => {
    const quem = await admin();
    const convidado = await criarUsuarioNoBanco(prisma(), { situacao: "convidado" });
    const excluido = await editor();
    await servico.excluir({ id: excluido.id, por: quem.id, confirmacao: "EXCLUIR", ip: undefined });

    expect(
      await falhaDe(servico.desbloquear({ id: convidado.id, por: quem.id, enviarLinkDeSenha: false, ip: undefined })),
    ).toBeInstanceOf(ErroAcaoNaoPermitida);
    expect(
      await falhaDe(servico.desbloquear({ id: excluido.id, por: quem.id, enviarLinkDeSenha: false, ip: undefined })),
    ).toBeInstanceOf(ErroNaoEncontrado);
  });
});

describe("excluir (CA1.12, CA1.12b, CA2.7, CA2.10)", () => {
  async function varrer(texto: string) {
    const tabelas = ["usuario", "token", "sessao", "atividade"] as const;
    const achados: Record<string, number> = {};
    for (const tabela of tabelas) {
      const curinga = `%${texto}%`;
      const [linha] =
        tabela === "usuario"
          ? await prisma().$queryRaw<
              { total: number }[]
            >`SELECT count(*)::int AS total FROM usuario WHERE usuario::text ILIKE ${curinga}`
          : tabela === "token"
            ? await prisma().$queryRaw<
                { total: number }[]
              >`SELECT count(*)::int AS total FROM token WHERE token::text ILIKE ${curinga}`
            : tabela === "sessao"
              ? await prisma().$queryRaw<
                  { total: number }[]
                >`SELECT count(*)::int AS total FROM sessao WHERE sessao::text ILIKE ${curinga}`
              : await prisma().$queryRaw<
                  { total: number }[]
                >`SELECT count(*)::int AS total FROM atividade WHERE atividade::text ILIKE ${curinga}`;
      achados[tabela] = linha?.total ?? 0;
    }
    return achados;
  }

  it("sem digitar EXCLUIR: validação no campo confirmacao, e nada é apagado", async () => {
    const quem = await admin();
    const alvo = await editor();

    const erro = await falhaDe(servico.excluir({ id: alvo.id, por: quem.id, confirmacao: "excluir", ip: undefined }));

    expect(erro).toBeInstanceOf(ErroDeValidacao);
    expect((erro as ErroDeValidacao).campos).toHaveProperty("confirmacao");
    expect((await prisma().usuario.findUniqueOrThrow({ where: { id: alvo.id } })).situacao).toBe("ativo");
  });

  it("apaga nome, e-mail, senha, sessões e links (com o e-mail novo de uma troca pendente), mantém o id e o histórico, e libera o e-mail", async () => {
    const quem = await admin();
    const alvo = await editor({ nome: "Fulano Muito Especial", email: "fulano.especial@exemplo.com" });
    await sessaoDe(alvo.id);
    await tokenDe(alvo.id, "trocar_email");
    await servico.editar({ id: alvo.id, por: quem.id, nome: "Fulano Muito Especial", ip: undefined });

    await servico.excluir({ id: alvo.id, por: quem.id, confirmacao: "EXCLUIR", ip: "203.0.113.7" });

    const linha = await prisma().usuario.findUniqueOrThrow({ where: { id: alvo.id } });
    expect(linha).toMatchObject({ situacao: "excluido", nome: null, email: null, senhaHash: null });
    expect(linha.excluidoEm).toEqual(new Date(agora));
    expect(await prisma().sessao.count({ where: { usuarioId: alvo.id } })).toBe(0);
    expect(await prisma().token.count({ where: { usuarioId: alvo.id } })).toBe(0);
    for (const procurado of ["Fulano Muito Especial", "fulano.especial@exemplo.com", "novo-do-excluido@exemplo.com"]) {
      expect(await varrer(procurado)).toEqual({ usuario: 0, token: 0, sessao: 0, atividade: 0 });
    }
    expect(
      await prisma().atividade.count({ where: { OR: [{ usuarioId: alvo.id }, { alvoId: alvo.id }] } }),
    ).toBeGreaterThan(0);
    const novo = await servico.convidar(pedidoDeConvite(quem.id, { email: "fulano.especial@exemplo.com" }));
    expect(novo.usuario.id).not.toBe(alvo.id);
  });

  it("ninguém exclui a si mesmo", async () => {
    const quem = await admin();

    expect(
      await falhaDe(servico.excluir({ id: quem.id, por: quem.id, confirmacao: "EXCLUIR", ip: undefined })),
    ).toBeInstanceOf(ErroAcaoNaoPermitida);
  });

  it("ações sobre excluído dão 404", async () => {
    const quem = await admin();
    const alvo = await editor();
    await servico.excluir({ id: alvo.id, por: quem.id, confirmacao: "EXCLUIR", ip: undefined });
    const base = { id: alvo.id, por: quem.id, ip: undefined };

    const erros = await Promise.all([
      falhaDe(servico.editar({ ...base, nome: "Ab Cd" })),
      falhaDe(servico.desativar(base)),
      falhaDe(servico.reativar(base)),
      falhaDe(servico.desbloquear({ ...base, enviarLinkDeSenha: false })),
      falhaDe(servico.reenviarConvite(base)),
      falhaDe(servico.excluir({ ...base, confirmacao: "EXCLUIR" })),
    ]);

    for (const erro of erros) expect(erro).toBeInstanceOf(ErroNaoEncontrado);
  });

  it("dois Administradores se excluindo ao mesmo tempo: sobra pelo menos um ativo (CA4.1)", async () => {
    for (let rodada = 0; rodada < 5; rodada++) {
      await prisma().usuario.updateMany({ where: { papel: "admin", situacao: "ativo" }, data: { papel: "editor" } });
      const a = await admin();
      const b = await admin();

      await Promise.all([
        falhaDe(servico.excluir({ id: b.id, por: a.id, confirmacao: "EXCLUIR", ip: undefined })),
        falhaDe(servico.excluir({ id: a.id, por: b.id, confirmacao: "EXCLUIR", ip: undefined })),
      ]);

      expect(await prisma().usuario.count({ where: { papel: "admin", situacao: "ativo" } })).toBeGreaterThanOrEqual(1);
    }
  }, 60_000);
});

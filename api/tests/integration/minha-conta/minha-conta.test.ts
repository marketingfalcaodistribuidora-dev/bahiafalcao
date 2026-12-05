// Minha conta no PostgreSQL real (spec 002, T012; RN15, RN17, RN20; CA1.13 a CA1.13d, CA1.14, CA2.8, CA3.7,
// CA3.11, CA4.7, CA5.10, CA5.11): trocar nome, senha e e-mail (a senha atual pedida, errar conta no
// bloqueio do login, nada muda até confirmar o e-mail novo) e os aparelhos (sessões da própria pessoa).
import { Writable } from "node:stream";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { criarAvisos } from "../../../src/modules/auth/avisos.js";
import { FilaDeHash } from "../../../src/modules/auth/fila-de-hash.js";
import { gerarHash, verificarHash } from "../../../src/modules/auth/senha.js";
import { criarSessao } from "../../../src/modules/auth/sessoes.js";
import { emitirToken, hashDoToken } from "../../../src/modules/auth/tokens.js";
import { FilaDeTarefas } from "../../../src/modules/email/fila-de-tarefas.js";
import { EmailDeMemoria } from "../../../src/modules/email/memoria.js";
import { ligacoesDaAdmin } from "../../../src/modules/email/modelos.js";
import { criarServicoDeMinhaConta, type ServicoDeMinhaConta } from "../../../src/modules/minha-conta/servico.js";
import { criarLogDeSeguranca } from "../../../src/modules/seguranca/seguranca.js";
import { derivarSubchaves, conferirTokenCsrf } from "../../../src/plugins/csrf.js";
import { mascarar } from "../../../src/plugins/logs.js";
import { criarBanco, type Banco } from "../../../src/shared/banco.js";
import {
  ErroContaBloqueada,
  ErroDeConflito,
  ErroDeValidacao,
  ErroIndisponivel,
  ErroLinkInvalido,
  ErroMuitasRequisicoes,
  ErroNaoEncontrado,
  ErroSenhaAtualIncorreta,
  ErroSessaoExpirada,
} from "../../../src/shared/erros.js";
import { configuracaoDeTeste } from "../../unit/app/apoio-app.js";
import { criarBancoDoArquivo, type BancoDoArquivo } from "../../apoio/banco.js";
import { AGORA_DE_TESTE, criarUsuarioNoBanco } from "../../apoio/fabricas.js";

const SENHA = "Cavalo-Azul-7Lua";
const NOVA_SENHA = "Pinguim-Verde-9Sol";
const MINUTO = 60 * 1000;
const HORA = 60 * MINUTO;
const base = configuracaoDeTeste().acesso;
const subchaves = derivarSubchaves(base.segredo);

let doArquivo: BancoDoArquivo;
let banco: Banco;
let hashDaSenha: string;
let agora = AGORA_DE_TESTE.getTime();
let email: EmailDeMemoria;
let filaDeEnvio: FilaDeTarefas;
let filaDoBanco: FilaDeTarefas;
let servico: ServicoDeMinhaConta;
let logDeSeguranca: string[];
let hashesCalculados = 0;
const prisma = () => banco.administracao;
const relogio = { agora: () => agora };

class FilaQueConta extends FilaDeHash {
  override executar<T>(tarefa: () => Promise<T>, bilhete?: () => void): Promise<T> {
    hashesCalculados += 1;
    return super.executar(tarefa, bilhete);
  }
}

/** O hash nem roda: a fila responde 503, como sob carga. */
class FilaSemPrazo extends FilaDeHash {
  override executar<T>(): Promise<T> {
    return Promise.reject(new ErroIndisponivel(1));
  }
}

/** A fila não tem vaga: nem a primeira reserva passa (503 antes de tocar no banco). */
class FilaSemVaga extends FilaDeHash {
  override reservarVaga(): null {
    return null;
  }
}

/** Só a primeira reserva passa: conferir a senha atual roda, mas não sobra vaga para gerar a nova. */
class FilaComUmaVaga extends FilaDeHash {
  private reservas = 0;
  override reservarVaga(): (() => void) | null {
    this.reservas += 1;
    return this.reservas === 1 ? super.reservarVaga() : null;
  }
}

/** Outra coisa acontece no banco enquanto o hash roda (um Administrador desativa, a dona troca a senha...). */
class FilaComEfeitoNoMeio extends FilaDeHash {
  constructor(private readonly efeito: () => Promise<unknown>) {
    super({ concorrencia: 2, hashesPorSegundo: 1000, relogio });
  }
  override async executar<T>(tarefa: () => Promise<T>, bilhete?: () => void): Promise<T> {
    const resultado = await super.executar(tarefa, bilhete);
    await this.efeito();
    return resultado;
  }
}

function montar(ajustes: { limiteEmailsPorHora?: number; filaDeHash?: FilaDeHash } = {}) {
  email = new EmailDeMemoria();
  filaDeEnvio = new FilaDeTarefas({
    concorrencia: 5,
    maximoPorFaixa: { avisos: 100, esqueci: 20 },
    relogio: () => agora,
  });
  filaDoBanco = new FilaDeTarefas({
    concorrencia: 2,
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
  const seguranca = criarLogDeSeguranca(logger);
  const configuracao = { ...base, limiteEmailsPorHora: ajustes.limiteEmailsPorHora ?? base.limiteEmailsPorHora };
  const ligacoes = ligacoesDaAdmin(configuracao.urlDaAdmin);
  const avisos = criarAvisos({
    banco: prisma(),
    email,
    filaDeEnvio,
    filaDoBanco,
    ligacoes,
    configuracao,
    relogio,
    seguranca,
  });
  servico = criarServicoDeMinhaConta({
    banco: prisma(),
    relogio,
    configuracao,
    filaDeHash: ajustes.filaDeHash ?? new FilaQueConta({ concorrencia: 2, hashesPorSegundo: 1000, relogio }),
    chaveCsrf: subchaves.csrf,
    seguranca,
    avisos,
  });
}

beforeAll(async () => {
  doArquivo = await criarBancoDoArquivo();
  banco = criarBanco({ url: doArquivo.url, conexoes: { publico: 2, administracao: 5 } });
  hashDaSenha = await gerarHash(SENHA);
});
afterAll(async () => {
  await banco.fechar();
  await doArquivo.apagar();
});
beforeEach(() => {
  agora = AGORA_DE_TESTE.getTime();
  hashesCalculados = 0;
  montar();
});

const falhaDe = (promessa: Promise<unknown>) =>
  promessa.then(
    () => null,
    (erro: unknown) => erro,
  );
const pessoa = (ajustes: Parameters<typeof criarUsuarioNoBanco>[1] = {}) =>
  criarUsuarioNoBanco(prisma(), { senhaHash: hashDaSenha, ...ajustes });
const sessaoDe = (usuarioId: string, userAgent?: string) =>
  prisma().$transaction((tx) =>
    criarSessao(tx, {
      usuarioId,
      lembrar: false,
      userAgent,
      ip: undefined,
      agora: new Date(agora),
      configuracao: base.sessao,
    }),
  );
const link = async (usuarioId: string, tipo: "redefinir_senha" | "trocar_email", emailNovo?: string) =>
  (
    await prisma().$transaction((tx) =>
      emitirToken(tx, {
        usuarioId,
        tipo,
        validadeMs: HORA,
        agora: new Date(agora),
        ...(emailNovo && { emailNovo }),
      }),
    )
  ).token;
const depoisDosEnvios = async () => {
  await filaDoBanco.esvaziar(5000);
  await filaDeEnvio.esvaziar(5000);
};
const eu = (usuarioId: string, sessaoId: string) => ({ usuarioId, sessaoId, ip: "203.0.113.7", requisicaoId: "r-1" });

describe("ver a própria conta (CA1.13)", () => {
  it("devolve a pessoa, o token CSRF da sessão e nenhum e-mail pendente", async () => {
    const quem = await pessoa({ nome: "Ana Souza" });
    const { sessao } = await sessaoDe(quem.id);

    const conta = await servico.ver(eu(quem.id, sessao.id));

    expect(conta.usuario).toMatchObject({
      id: quem.id,
      nome: "Ana Souza",
      email: quem.email,
      papel: "editor",
      situacao: "ativo",
    });
    expect(conferirTokenCsrf(subchaves.csrf, sessao.id, conta.csrfToken)).toBe(true);
    expect(conta.emailPendente).toBeUndefined();
  });

  it("mostra o e-mail novo enquanto a troca não foi confirmada, e para de mostrar depois de vencida", async () => {
    const quem = await pessoa();
    const { sessao } = await sessaoDe(quem.id);
    await link(quem.id, "trocar_email", "novo@exemplo.com");

    const pendente = await servico.ver(eu(quem.id, sessao.id));
    agora += 2 * HORA;
    const vencida = await servico.ver(eu(quem.id, sessao.id));

    expect(pendente.emailPendente).toBe("novo@exemplo.com");
    expect(vencida.emailPendente).toBeUndefined();
  });
});

describe("pessoa que já não está ativa (a sessão caiu no meio da requisição)", () => {
  it("ver a conta de quem foi desativado: ErroNaoEncontrado", async () => {
    const quem = await pessoa({ situacao: "desativado" });
    const { sessao } = await sessaoDe(quem.id);

    expect(await falhaDe(servico.ver(eu(quem.id, sessao.id)))).toBeInstanceOf(ErroNaoEncontrado);
  });
});

describe("trocar o nome (CA1.13)", () => {
  it("chamado sem nome nem e-mail (fora da rota, que exige um dos dois): devolve a conta como está e nada grava", async () => {
    const quem = await pessoa({ nome: "Nome Que Fica" });
    const { sessao } = await sessaoDe(quem.id);

    const { usuario } = await servico.editar(eu(quem.id, sessao.id));

    expect(usuario.nome).toBe("Nome Que Fica");
    expect(await prisma().atividade.count({ where: { usuarioId: quem.id } })).toBe(0);
  });

  it("vale na hora e fica registrado, sem o nome na atividade", async () => {
    const quem = await pessoa({ nome: "Nome Antigo" });
    const { sessao } = await sessaoDe(quem.id);

    const { usuario } = await servico.editar({ ...eu(quem.id, sessao.id), nome: "Nome Novo Especial" });

    expect(usuario.nome).toBe("Nome Novo Especial");
    expect((await prisma().usuario.findUniqueOrThrow({ where: { id: quem.id } })).nome).toBe("Nome Novo Especial");
    const linhas = await prisma().atividade.findMany({ where: { usuarioId: quem.id, acao: "nome_alterado" } });
    expect(linhas).toHaveLength(1);
    expect(JSON.stringify(linhas)).not.toContain("Nome Novo Especial");
    expect(hashesCalculados).toBe(0);
  });
});

describe("trocar a senha (CA1.13, CA3.11, CA5.10)", () => {
  it("pede a atual, grava a nova, encerra as OUTRAS sessões, mata os links de redefinição e avisa", async () => {
    const quem = await pessoa();
    const atual = await sessaoDe(quem.id);
    const outra = await sessaoDe(quem.id);
    await link(quem.id, "redefinir_senha");

    await servico.trocarSenha({ ...eu(quem.id, atual.sessao.id), senhaAtual: SENHA, senhaNova: NOVA_SENHA });
    await depoisDosEnvios();

    const depois = await prisma().usuario.findUniqueOrThrow({ where: { id: quem.id } });
    expect(await verificarHash(NOVA_SENHA, depois.senhaHash ?? "")).toBe(true);
    expect(await verificarHash(SENHA, depois.senhaHash ?? "")).toBe(false);
    expect(await prisma().sessao.count({ where: { id: atual.sessao.id } })).toBe(1);
    expect(await prisma().sessao.count({ where: { id: outra.sessao.id } })).toBe(0);
    expect(
      await prisma().token.count({
        where: { usuarioId: quem.id, tipo: "redefinir_senha", usadoEm: null, invalidadoEm: null },
      }),
    ).toBe(0);
    expect(email.enviadas.map((m) => m.assunto)).toEqual(["Sua senha da administração Falcão foi alterada"]);
    expect(await prisma().atividade.count({ where: { usuarioId: quem.id, acao: "senha_alterada" } })).toBe(1);
  });

  it("cancela a troca de e-mail pendente: o link de confirmação deixa de valer e o e-mail não muda (RN15)", async () => {
    // Quem roubou a senha pede a troca para um e-mail dele; a dona recebe o aviso e troca a senha.
    const quem = await pessoa();
    const { sessao } = await sessaoDe(quem.id);
    const token = await link(quem.id, "trocar_email", "invasor@exemplo.com");

    await servico.trocarSenha({ ...eu(quem.id, sessao.id), senhaAtual: SENHA, senhaNova: NOVA_SENHA });
    const erro = await falhaDe(servico.confirmarTrocaDeEmail({ token, ip: undefined, requisicaoId: undefined }));

    expect(erro).toBeInstanceOf(ErroLinkInvalido);
    expect((await prisma().usuario.findUniqueOrThrow({ where: { id: quem.id } })).email).toBe(quem.email);
  });

  it("senha atual errada: ErroSenhaAtualIncorreta (403, nunca 401), nada muda, e conta no bloqueio do login", async () => {
    const quem = await pessoa();
    const { sessao } = await sessaoDe(quem.id);

    const erro = await falhaDe(
      servico.trocarSenha({ ...eu(quem.id, sessao.id), senhaAtual: "errada", senhaNova: NOVA_SENHA }),
    );

    expect(erro).toBeInstanceOf(ErroSenhaAtualIncorreta);
    const depois = await prisma().usuario.findUniqueOrThrow({ where: { id: quem.id } });
    expect(depois.senhaHash).toBe(hashDaSenha);
    expect(depois.tentativasFalhas).toBe(1);
    expect(email.enviadas).toHaveLength(0);
  });

  it("cinco erros bloqueiam a conta, e a sexta tentativa (até com a senha certa) é 423 sem calcular hash", async () => {
    const quem = await pessoa();
    const { sessao } = await sessaoDe(quem.id);
    for (let i = 0; i < 5; i++) {
      await falhaDe(servico.trocarSenha({ ...eu(quem.id, sessao.id), senhaAtual: "errada", senhaNova: NOVA_SENHA }));
    }
    const antes = hashesCalculados;

    const erro = await falhaDe(
      servico.trocarSenha({ ...eu(quem.id, sessao.id), senhaAtual: SENHA, senhaNova: NOVA_SENHA }),
    );

    expect(erro).toBeInstanceOf(ErroContaBloqueada);
    expect(hashesCalculados).toBe(antes);
    expect(await prisma().atividade.count({ where: { usuarioId: quem.id, acao: "conta_bloqueada" } })).toBe(1);
  });

  it("a senha certa zera a contagem de erros", async () => {
    const quem = await pessoa({ tentativasFalhas: 3, primeiraFalhaEm: new Date(agora) });
    const { sessao } = await sessaoDe(quem.id);

    await servico.trocarSenha({ ...eu(quem.id, sessao.id), senhaAtual: SENHA, senhaNova: NOVA_SENHA });

    expect(await prisma().usuario.findUniqueOrThrow({ where: { id: quem.id } })).toMatchObject({
      tentativasFalhas: 0,
      primeiraFalhaEm: null,
    });
  });

  it("a senha nova fora das regras é 400 no campo senhaNova, sem hash e sem gastar tentativa", async () => {
    const quem = await pessoa();
    const { sessao } = await sessaoDe(quem.id);

    const erro = await falhaDe(servico.trocarSenha({ ...eu(quem.id, sessao.id), senhaAtual: SENHA, senhaNova: "abc" }));

    expect(erro).toBeInstanceOf(ErroDeValidacao);
    expect((erro as ErroDeValidacao).campos).toHaveProperty("senhaNova");
    expect(hashesCalculados).toBe(0);
    expect((await prisma().usuario.findUniqueOrThrow({ where: { id: quem.id } })).tentativasFalhas).toBe(0);
  });

  it("fila de hash sem prazo (503): a tentativa é devolvida e a senha não muda (CA5.8)", async () => {
    montar({ filaDeHash: new FilaSemPrazo({ concorrencia: 2, hashesPorSegundo: 1000, relogio }) });
    const quem = await pessoa({ tentativasFalhas: 2, primeiraFalhaEm: new Date(agora) });
    const { sessao } = await sessaoDe(quem.id);

    const erro = await falhaDe(
      servico.trocarSenha({ ...eu(quem.id, sessao.id), senhaAtual: SENHA, senhaNova: NOVA_SENHA }),
    );

    expect(erro).toBeInstanceOf(ErroIndisponivel);
    const depois = await prisma().usuario.findUniqueOrThrow({ where: { id: quem.id } });
    expect(depois.tentativasFalhas).toBe(2);
    expect(depois.senhaHash).toBe(hashDaSenha);
  });

  it("a sessão de quem pediu cai durante os hashes (a dona redefiniu a senha): a senha não muda", async () => {
    const quem = await pessoa();
    const { sessao } = await sessaoDe(quem.id);
    montar({ filaDeHash: new FilaComEfeitoNoMeio(() => prisma().sessao.deleteMany({ where: { id: sessao.id } })) });

    const erro = await falhaDe(
      servico.trocarSenha({ ...eu(quem.id, sessao.id), senhaAtual: SENHA, senhaNova: NOVA_SENHA }),
    );

    expect(erro).toBeInstanceOf(ErroSessaoExpirada);
    expect((await prisma().usuario.findUniqueOrThrow({ where: { id: quem.id } })).senhaHash).toBe(hashDaSenha);
  });

  it("fila de hash sem vaga (503): nem a tentativa é reservada, e a senha não muda (CA5.8)", async () => {
    montar({ filaDeHash: new FilaSemVaga({ concorrencia: 2, hashesPorSegundo: 1000, relogio }) });
    const quem = await pessoa();
    const { sessao } = await sessaoDe(quem.id);

    const erro = await falhaDe(
      servico.trocarSenha({ ...eu(quem.id, sessao.id), senhaAtual: SENHA, senhaNova: NOVA_SENHA }),
    );

    expect(erro).toBeInstanceOf(ErroIndisponivel);
    const depois = await prisma().usuario.findUniqueOrThrow({ where: { id: quem.id } });
    expect(depois).toMatchObject({ tentativasFalhas: 0, senhaHash: hashDaSenha });
  });

  it("sem vaga para o segundo hash (gerar a nova): 503 e a senha não muda (CA5.8)", async () => {
    montar({ filaDeHash: new FilaComUmaVaga({ concorrencia: 2, hashesPorSegundo: 1000, relogio }) });
    const quem = await pessoa();
    const { sessao } = await sessaoDe(quem.id);

    const erro = await falhaDe(
      servico.trocarSenha({ ...eu(quem.id, sessao.id), senhaAtual: SENHA, senhaNova: NOVA_SENHA }),
    );

    expect(erro).toBeInstanceOf(ErroIndisponivel);
    expect((await prisma().usuario.findUniqueOrThrow({ where: { id: quem.id } })).senhaHash).toBe(hashDaSenha);
  });

  it("desativada enquanto os hashes rodam: a senha não muda (ErroNaoEncontrado)", async () => {
    const quem = await pessoa();
    const { sessao } = await sessaoDe(quem.id);
    montar({
      filaDeHash: new FilaComEfeitoNoMeio(() =>
        prisma().usuario.update({ where: { id: quem.id }, data: { situacao: "desativado" } }),
      ),
    });

    const erro = await falhaDe(
      servico.trocarSenha({ ...eu(quem.id, sessao.id), senhaAtual: SENHA, senhaNova: NOVA_SENHA }),
    );

    expect(erro).toBeInstanceOf(ErroNaoEncontrado);
    expect((await prisma().usuario.findUniqueOrThrow({ where: { id: quem.id } })).senhaHash).toBe(hashDaSenha);
  });

  it("usa dois hashes, um depois do outro: conferir a atual e gerar a nova (nunca aninhados)", async () => {
    const quem = await pessoa();
    const { sessao } = await sessaoDe(quem.id);

    await servico.trocarSenha({ ...eu(quem.id, sessao.id), senhaAtual: SENHA, senhaNova: NOVA_SENHA });

    expect(hashesCalculados).toBe(2);
  });
});

describe("trocar o e-mail (CA1.13b, CA1.13c, CA1.13d, CA4.7, CA5.10, CA5.11)", () => {
  it("sem a senha atual: 400 no campo senhaAtual; nada é gravado nem enviado", async () => {
    const quem = await pessoa();
    const { sessao } = await sessaoDe(quem.id);

    const erro = await falhaDe(servico.editar({ ...eu(quem.id, sessao.id), emailNovo: "novo@exemplo.com" }));
    await depoisDosEnvios();

    expect(erro).toBeInstanceOf(ErroDeValidacao);
    expect((erro as ErroDeValidacao).campos).toHaveProperty("senhaAtual");
    expect(await prisma().token.count({ where: { usuarioId: quem.id, tipo: "trocar_email" } })).toBe(0);
    expect(email.enviadas).toHaveLength(0);
    expect(hashesCalculados).toBe(0);
  });

  it("com a senha atual errada: 403, conta no bloqueio, e nada é gravado nem enviado", async () => {
    const quem = await pessoa();
    const { sessao } = await sessaoDe(quem.id);

    const erro = await falhaDe(
      servico.editar({ ...eu(quem.id, sessao.id), emailNovo: "novo@exemplo.com", senhaAtual: "errada" }),
    );
    await depoisDosEnvios();

    expect(erro).toBeInstanceOf(ErroSenhaAtualIncorreta);
    expect(await prisma().token.count({ where: { usuarioId: quem.id, tipo: "trocar_email" } })).toBe(0);
    expect(email.enviadas).toHaveLength(0);
    expect((await prisma().usuario.findUniqueOrThrow({ where: { id: quem.id } })).tentativasFalhas).toBe(1);
  });

  it("com a senha certa: nada muda até confirmar, o link vai ao e-mail NOVO e um aviso ao ANTIGO (com o novo mascarado)", async () => {
    const quem = await pessoa({ nome: "Ana Souza" });
    const { sessao } = await sessaoDe(quem.id);

    const { usuario, emailPendente } = await servico.editar({
      ...eu(quem.id, sessao.id),
      emailNovo: "Novo.Endereco@Exemplo.com ",
      senhaAtual: SENHA,
    });
    await depoisDosEnvios();

    expect(emailPendente).toBe("novo.endereco@exemplo.com");
    expect(usuario.email).toBe(quem.email);
    expect((await prisma().usuario.findUniqueOrThrow({ where: { id: quem.id } })).email).toBe(quem.email);
    const paraONovo = email.enviadas.find((m) => m.para === "novo.endereco@exemplo.com");
    const paraOAntigo = email.enviadas.find((m) => m.para === quem.email);
    expect(paraONovo?.assunto).toBe("Confirme o seu novo e-mail na administração Falcão");
    expect(paraONovo?.texto).toMatch(/confirmar-email#token=[A-Za-z0-9_-]{43}/);
    expect(paraOAntigo?.assunto).toBe("Pediram para trocar o e-mail da sua conta Falcão");
    expect(paraOAntigo?.texto).toContain("n***@exemplo.com");
    expect(paraOAntigo?.texto).not.toContain("novo.endereco@exemplo.com");
    expect(await prisma().atividade.count({ where: { usuarioId: quem.id, acao: "troca_email_pedida" } })).toBe(1);
  });

  it("e-mail já usado por outra pessoa (até convidada): 409 no campo emailNovo, e nada é enviado", async () => {
    const quem = await pessoa();
    const outra = await criarUsuarioNoBanco(prisma(), { situacao: "convidado" });
    const { sessao } = await sessaoDe(quem.id);

    const erro = await falhaDe(
      servico.editar({ ...eu(quem.id, sessao.id), emailNovo: (outra.email ?? "").toUpperCase(), senhaAtual: SENHA }),
    );
    await depoisDosEnvios();

    expect(erro).toBeInstanceOf(ErroDeConflito);
    expect((erro as ErroDeConflito).campos).toHaveProperty("emailNovo");
    expect(email.enviadas).toHaveLength(0);
  });

  it("pedir a troca para o e-mail que já é o seu (D36): 409, antes do hash, sem link nem aviso", async () => {
    const quem = await pessoa();
    const { sessao } = await sessaoDe(quem.id);

    const erro = await falhaDe(
      servico.editar({ ...eu(quem.id, sessao.id), emailNovo: quem.email ?? "", senhaAtual: SENHA }),
    );
    await depoisDosEnvios();

    expect(erro).toBeInstanceOf(ErroDeConflito);
    expect((erro as ErroDeConflito).campos).toEqual({ emailNovo: "Este já é o seu e-mail." });
    expect(hashesCalculados).toBe(0);
    expect(email.enviadas).toHaveLength(0);
  });

  it("pedir de novo invalida o link anterior (um só link de troca pendente por pessoa)", async () => {
    const quem = await pessoa();
    const { sessao } = await sessaoDe(quem.id);
    await servico.editar({ ...eu(quem.id, sessao.id), emailNovo: "um@exemplo.com", senhaAtual: SENHA });
    await servico.editar({ ...eu(quem.id, sessao.id), emailNovo: "dois@exemplo.com", senhaAtual: SENHA });

    const vivos = await prisma().token.findMany({
      where: { usuarioId: quem.id, tipo: "trocar_email", usadoEm: null, invalidadoEm: null },
    });

    expect(vivos).toHaveLength(1);
    expect(vivos[0]?.emailNovo).toBe("dois@exemplo.com");
  });

  it("fila de hash sem prazo (503): a tentativa é devolvida e nenhum link de troca nasce (CA5.8)", async () => {
    montar({ filaDeHash: new FilaSemPrazo({ concorrencia: 2, hashesPorSegundo: 1000, relogio }) });
    const quem = await pessoa();
    const { sessao } = await sessaoDe(quem.id);

    const erro = await falhaDe(
      servico.editar({ ...eu(quem.id, sessao.id), emailNovo: "novo@exemplo.com", senhaAtual: SENHA }),
    );
    await depoisDosEnvios();

    expect(erro).toBeInstanceOf(ErroIndisponivel);
    expect((await prisma().usuario.findUniqueOrThrow({ where: { id: quem.id } })).tentativasFalhas).toBe(0);
    expect(await prisma().token.count({ where: { usuarioId: quem.id, tipo: "trocar_email" } })).toBe(0);
    expect(email.enviadas).toHaveLength(0);
  });

  it("desativada enquanto a senha atual é conferida: nenhum link de troca nasce e nada é enviado", async () => {
    const quem = await pessoa();
    const { sessao } = await sessaoDe(quem.id);
    montar({
      filaDeHash: new FilaComEfeitoNoMeio(() =>
        prisma().usuario.update({ where: { id: quem.id }, data: { situacao: "desativado" } }),
      ),
    });

    const erro = await falhaDe(
      servico.editar({ ...eu(quem.id, sessao.id), emailNovo: "novo@exemplo.com", senhaAtual: SENHA }),
    );
    await depoisDosEnvios();

    expect(erro).toBeInstanceOf(ErroNaoEncontrado);
    expect(await prisma().token.count({ where: { usuarioId: quem.id, tipo: "trocar_email" } })).toBe(0);
    expect(email.enviadas).toHaveLength(0);
  });

  it("a sessão de quem pediu cai enquanto a senha atual é conferida (a dona trocou a senha): nenhum link de troca nasce", async () => {
    const quem = await pessoa();
    const { sessao } = await sessaoDe(quem.id);
    montar({ filaDeHash: new FilaComEfeitoNoMeio(() => prisma().sessao.deleteMany({ where: { id: sessao.id } })) });

    const erro = await falhaDe(
      servico.editar({ ...eu(quem.id, sessao.id), emailNovo: "invasor@exemplo.com", senhaAtual: SENHA }),
    );
    await depoisDosEnvios();

    expect(erro).toBeInstanceOf(ErroSessaoExpirada);
    expect(await prisma().token.count({ where: { usuarioId: quem.id, tipo: "trocar_email" } })).toBe(0);
    expect(email.enviadas).toHaveLength(0);
  });

  it("nome e e-mail juntos: o nome também fica registrado como nome_alterado", async () => {
    const quem = await pessoa();
    const { sessao } = await sessaoDe(quem.id);

    await servico.editar({
      ...eu(quem.id, sessao.id),
      nome: "Nome Novo Junto",
      emailNovo: "junto@exemplo.com",
      senhaAtual: SENHA,
    });

    expect(await prisma().atividade.count({ where: { usuarioId: quem.id, acao: "nome_alterado" } })).toBe(1);
  });

  it("teto de e-mails por hora (CA5.11): passou, 429 e nenhum e-mail sai", async () => {
    montar({ limiteEmailsPorHora: 2 });
    const quem = await pessoa();
    const { sessao } = await sessaoDe(quem.id);
    await servico.editar({ ...eu(quem.id, sessao.id), emailNovo: "a@exemplo.com", senhaAtual: SENHA });
    await servico.editar({ ...eu(quem.id, sessao.id), emailNovo: "b@exemplo.com", senhaAtual: SENHA });
    await depoisDosEnvios();
    const enviados = email.enviadas.length;

    const erro = await falhaDe(
      servico.editar({ ...eu(quem.id, sessao.id), emailNovo: "c@exemplo.com", senhaAtual: SENHA }),
    );
    await depoisDosEnvios();

    expect(erro).toBeInstanceOf(ErroMuitasRequisicoes);
    expect(email.enviadas).toHaveLength(enviados);
  });

  it("no teto de e-mails por hora (CA5.11), o 429 vem antes do hash: nenhum hash e nenhuma tentativa gasta", async () => {
    montar({ limiteEmailsPorHora: 2 });
    const quem = await pessoa();
    const { sessao } = await sessaoDe(quem.id);
    await servico.editar({ ...eu(quem.id, sessao.id), emailNovo: "d@exemplo.com", senhaAtual: SENHA });
    await servico.editar({ ...eu(quem.id, sessao.id), emailNovo: "e@exemplo.com", senhaAtual: SENHA });
    const hashesAntes = hashesCalculados;

    const erro = await falhaDe(
      servico.editar({ ...eu(quem.id, sessao.id), emailNovo: "f@exemplo.com", senhaAtual: "Senha-Errada-1" }),
    );

    expect(erro).toBeInstanceOf(ErroMuitasRequisicoes);
    expect(hashesCalculados).toBe(hashesAntes);
    expect((await prisma().usuario.findUniqueOrThrow({ where: { id: quem.id } })).tentativasFalhas).toBe(0);
  });

  describe("confirmar no e-mail novo", () => {
    it("o e-mail muda, o link deixa de valer, todas as sessões e os outros links caem, e o antigo recebe o aviso", async () => {
      const quem = await pessoa({ nome: "Ana Souza" });
      const sessao = await sessaoDe(quem.id);
      const outra = await sessaoDe(quem.id);
      await link(quem.id, "redefinir_senha");
      const token = await link(quem.id, "trocar_email", "confirmado@exemplo.com");

      await servico.confirmarTrocaDeEmail({ token, ip: "203.0.113.7", requisicaoId: "r-1" });
      await depoisDosEnvios();

      const depois = await prisma().usuario.findUniqueOrThrow({ where: { id: quem.id } });
      expect(depois.email).toBe("confirmado@exemplo.com");
      expect(await prisma().sessao.count({ where: { id: { in: [sessao.sessao.id, outra.sessao.id] } } })).toBe(0);
      expect(await prisma().token.count({ where: { usuarioId: quem.id, usadoEm: null, invalidadoEm: null } })).toBe(0);
      const aviso = email.enviadas.find((m) => m.para === quem.email);
      expect(aviso?.assunto).toBe("O e-mail da sua conta Falcão foi trocado");
      expect(aviso?.texto).toContain("c***@exemplo.com");
      expect(
        await falhaDe(servico.confirmarTrocaDeEmail({ token, ip: undefined, requisicaoId: undefined })),
      ).toBeInstanceOf(ErroLinkInvalido);
      expect(await prisma().atividade.count({ where: { usuarioId: quem.id, acao: "troca_email_confirmada" } })).toBe(1);
    });

    it("link inválido (inexistente, de outro tipo, vencido, fora do formato) dá sempre link_invalido", async () => {
      const quem = await pessoa();
      const deOutroTipo = await link(quem.id, "redefinir_senha");
      const vencido = await link(quem.id, "trocar_email", "x@exemplo.com");
      agora += 2 * HORA;

      const erros = await Promise.all(
        ["A".repeat(43), deOutroTipo, vencido, "abc"].map((token) =>
          falhaDe(servico.confirmarTrocaDeEmail({ token, ip: undefined, requisicaoId: undefined })),
        ),
      );

      for (const erro of erros) expect(erro).toBeInstanceOf(ErroLinkInvalido);
    });

    it("se alguém recebeu esse e-mail em convite no meio do caminho: 409, e o e-mail da pessoa não muda (CA4.7)", async () => {
      const quem = await pessoa();
      const token = await link(quem.id, "trocar_email", "disputado@exemplo.com");
      await criarUsuarioNoBanco(prisma(), { situacao: "convidado", email: "disputado@exemplo.com" });

      const erro = await falhaDe(servico.confirmarTrocaDeEmail({ token, ip: undefined, requisicaoId: undefined }));

      expect(erro).toBeInstanceOf(ErroDeConflito);
      expect((await prisma().usuario.findUniqueOrThrow({ where: { id: quem.id } })).email).toBe(quem.email);
    });

    it("pessoa desativada no meio do caminho: link inválido", async () => {
      const quem = await pessoa();
      const token = await link(quem.id, "trocar_email", "x@exemplo.com");
      await prisma().usuario.update({ where: { id: quem.id }, data: { situacao: "desativado" } });

      expect(
        await falhaDe(servico.confirmarTrocaDeEmail({ token, ip: undefined, requisicaoId: undefined })),
      ).toBeInstanceOf(ErroLinkInvalido);
    });

    it("duas abas ao mesmo tempo: só uma confirma", async () => {
      const quem = await pessoa();
      const token = await link(quem.id, "trocar_email", "unica@exemplo.com");

      const resultados = await Promise.all([
        falhaDe(servico.confirmarTrocaDeEmail({ token, ip: undefined, requisicaoId: undefined })),
        falhaDe(servico.confirmarTrocaDeEmail({ token, ip: undefined, requisicaoId: undefined })),
      ]);

      expect(resultados.filter((r) => r === null)).toHaveLength(1);
      expect(resultados.filter((r) => r instanceof ErroLinkInvalido)).toHaveLength(1);
    });

    it("guarda só o hash do link do e-mail novo", async () => {
      const quem = await pessoa();
      const { sessao } = await sessaoDe(quem.id);
      await servico.editar({ ...eu(quem.id, sessao.id), emailNovo: "hash@exemplo.com", senhaAtual: SENHA });
      await depoisDosEnvios();
      const token =
        /#token=([A-Za-z0-9_-]{43})/.exec(
          email.enviadas.find((m) => m.para === "hash@exemplo.com")?.texto ?? "",
        )?.[1] ?? "";

      const guardado = await prisma().token.findFirstOrThrow({ where: { usuarioId: quem.id, tipo: "trocar_email" } });

      expect(guardado.hash).toBe(hashDoToken(token));
      expect(JSON.stringify(guardado)).not.toContain(token);
    });
  });
});

describe("aparelhos (CA1.14, CA3.7)", () => {
  const CHROME =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

  it("lista só as próprias sessões, marcando a atual", async () => {
    const quem = await pessoa();
    const outraPessoa = await pessoa();
    const atual = await sessaoDe(quem.id, CHROME);
    const outra = await sessaoDe(quem.id);
    await sessaoDe(outraPessoa.id);

    const lista = await servico.listarSessoes(eu(quem.id, atual.sessao.id));

    expect(lista.map((s) => s.id).sort()).toEqual([atual.sessao.id, outra.sessao.id].sort());
    expect(lista.find((s) => s.id === atual.sessao.id)).toMatchObject({
      atual: true,
      navegador: "Chrome",
      sistema: "Windows",
    });
    expect(JSON.stringify(lista)).not.toMatch(/hash|token|203\.0\.113/i);
  });

  it("desconecta uma sessão própria; a de outra pessoa dá 404 e continua de pé", async () => {
    const quem = await pessoa();
    const outraPessoa = await pessoa();
    const atual = await sessaoDe(quem.id);
    const minha = await sessaoDe(quem.id);
    const dela = await sessaoDe(outraPessoa.id);

    await servico.desconectarSessao({ ...eu(quem.id, atual.sessao.id), id: minha.sessao.id });
    const erro = await falhaDe(servico.desconectarSessao({ ...eu(quem.id, atual.sessao.id), id: dela.sessao.id }));

    expect(await prisma().sessao.count({ where: { id: minha.sessao.id } })).toBe(0);
    expect(erro).toBeInstanceOf(ErroNaoEncontrado);
    expect(await prisma().sessao.count({ where: { id: dela.sessao.id } })).toBe(1);
  });

  it("'sair de todos os outros' mantém só a atual", async () => {
    const quem = await pessoa();
    const atual = await sessaoDe(quem.id);
    await sessaoDe(quem.id);
    await sessaoDe(quem.id);

    await servico.sairDeTodosOsOutros(eu(quem.id, atual.sessao.id));

    const restantes = await prisma().sessao.findMany({ where: { usuarioId: quem.id } });
    expect(restantes.map((s) => s.id)).toEqual([atual.sessao.id]);
  });
});

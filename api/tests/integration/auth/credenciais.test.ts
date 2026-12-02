// Aceitar convite, "esqueci a senha" e redefinir senha, no PostgreSQL real (spec 002, T010; RN14, RN15,
// RN23, RN24; CA1.2, CA1.6, CA1.6b, CA1.11b, CA2.1, CA2.5, CA2.9, CA4.2, CA4.11, CA5.2, CA5.9, CA6.2,
// CA6.3, CA7.2, CA7.10): o link só se gasta depois de a senha estar certa, link inválido não calcula
// hash, o consumo é atômico e travado na pessoa, redefinir encerra as outras sessões e os outros links,
// e o "esqueci" responde sem esperar banco nem e-mail.
import { Writable } from "node:stream";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { criarAvisos } from "../../../src/modules/auth/avisos.js";
import { criarServicoDeCredenciais, type ServicoDeCredenciais } from "../../../src/modules/auth/credenciais.js";
import { FilaDeHash } from "../../../src/modules/auth/fila-de-hash.js";
import { gerarHash, verificarHash } from "../../../src/modules/auth/senha.js";
import { criarSessao } from "../../../src/modules/auth/sessoes.js";
import { emitirToken, hashDoToken } from "../../../src/modules/auth/tokens.js";
import type { EmailSender } from "../../../src/modules/email/email.js";
import { FilaDeTarefas } from "../../../src/modules/email/fila-de-tarefas.js";
import { EmailDeMemoria } from "../../../src/modules/email/memoria.js";
import { ligacoesDaAdmin } from "../../../src/modules/email/modelos.js";
import { criarLogDeSeguranca } from "../../../src/modules/seguranca/seguranca.js";
import { criarServicoDeUsuarios } from "../../../src/modules/usuarios/servico.js";
import { derivarSubchaves } from "../../../src/plugins/csrf.js";
import { mascarar } from "../../../src/plugins/logs.js";
import { criarBanco, type Banco } from "../../../src/shared/banco.js";
import { ErroDeValidacao, ErroIndisponivel, ErroLinkInvalido } from "../../../src/shared/erros.js";
import { configuracaoDeTeste } from "../../unit/app/apoio-app.js";
import { contarConsultas } from "../../apoio/contar-consultas.js";
import { criarBancoDoArquivo, type BancoDoArquivo } from "../../apoio/banco.js";
import { AGORA_DE_TESTE, criarUsuarioNoBanco } from "../../apoio/fabricas.js";

const SENHA = "Cavalo-Azul-7Lua";
const NOVA_SENHA = "Pinguim-Verde-9Sol";
const MINUTO = 60 * 1000;
const HORA = 60 * MINUTO;
const DIA = 24 * HORA;
const configuracao = configuracaoDeTeste().acesso;
const subchaves = derivarSubchaves(configuracao.segredo);

let doArquivo: BancoDoArquivo;
let banco: Banco;
let hashDaSenha: string;
let agora = AGORA_DE_TESTE.getTime();
let email: EmailDeMemoria;
let filaDeHash: FilaDeHash;
let filaDeEnvio: FilaDeTarefas;
let filaDoBanco: FilaDeTarefas;
let hashesCalculados = 0;
let servico: ServicoDeCredenciais;
let logDeSeguranca: string[];
let consultas: ReturnType<typeof contarConsultas>;

const prisma = () => banco.administracao;
const relogio = { agora: () => agora };

class FilaQueConta extends FilaDeHash {
  override executar<T>(tarefa: () => Promise<T>, bilhete?: () => void): Promise<T> {
    hashesCalculados += 1;
    return super.executar(tarefa, bilhete);
  }
}

function montar(ajustes: { email?: EmailSender; filaDoBanco?: FilaDeTarefas; filaDeHash?: FilaDeHash } = {}) {
  email = new EmailDeMemoria();
  filaDeHash = ajustes.filaDeHash ?? new FilaQueConta({ concorrencia: 2, hashesPorSegundo: 100, relogio });
  filaDeEnvio = new FilaDeTarefas({
    concorrencia: 5,
    maximoPorFaixa: { avisos: 100, esqueci: 20 },
    relogio: () => agora,
  });
  filaDoBanco =
    ajustes.filaDoBanco ??
    new FilaDeTarefas({ concorrencia: 2, maximoPorFaixa: { avisos: 100, esqueci: 20 }, relogio: () => agora });
  logDeSeguranca = [];
  const destino = new Writable({
    write(pedaco: Buffer, _codificacao, pronto) {
      logDeSeguranca.push(pedaco.toString("utf8"));
      pronto();
    },
  });
  const logger = pino({ level: "info", formatters: { log: (o) => mascarar(o) as Record<string, unknown> } }, destino);
  const seguranca = criarLogDeSeguranca(logger);
  const ligacoes = ligacoesDaAdmin(configuracao.urlDaAdmin);
  const avisos = criarAvisos({
    banco: prisma(),
    email: ajustes.email ?? email,
    filaDeEnvio,
    filaDoBanco,
    ligacoes,
    configuracao,
    relogio,
    seguranca,
  });
  servico = criarServicoDeCredenciais({
    banco: prisma(),
    relogio,
    configuracao,
    filaDeHash,
    chaveCsrf: subchaves.csrf,
    chaveDoEmail: subchaves.email,
    seguranca,
    avisos,
    email: ajustes.email ?? email,
    ligacoes,
    filaDeEnvio,
    filaDoBanco,
  });
}

beforeAll(async () => {
  doArquivo = await criarBancoDoArquivo();
  banco = criarBanco({
    url: doArquivo.url,
    conexoes: { publico: 2, administracao: 5 },
    registrarConsultas: true,
  });
  consultas = contarConsultas(banco);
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

/** "ok" se deu certo; senão, o nome da classe do erro (para comparar desfechos sem `if` no teste). */
const desfecho = (resultado: PromiseSettledResult<unknown>) =>
  resultado.status === "fulfilled" ? "ok" : (resultado.reason as Error).constructor.name;

const ativo = (ajustes: Parameters<typeof criarUsuarioNoBanco>[1] = {}) =>
  criarUsuarioNoBanco(prisma(), { senhaHash: hashDaSenha, ...ajustes });
const convidado = () => criarUsuarioNoBanco(prisma(), { situacao: "convidado" });

/** Um link de e-mail vivo para a pessoa (a única vez em que o token existe fora do banco). */
async function link(
  usuarioId: string,
  tipo: "convite" | "redefinir_senha" | "trocar_email",
  extras: { validadeMs?: number; instante?: Date } = {},
) {
  const { token } = await prisma().$transaction((tx) =>
    emitirToken(tx, {
      usuarioId,
      tipo,
      validadeMs: extras.validadeMs ?? HORA,
      agora: extras.instante ?? new Date(agora),
      ...(tipo === "trocar_email" && { emailNovo: "novo@exemplo.com" }),
    }),
  );
  return token;
}

const pedido = (token: string, senha: string, extras: { cookieAntigo?: string; manterConectado?: boolean } = {}) => ({
  token,
  senha,
  manterConectado: extras.manterConectado ?? false,
  ip: "203.0.113.7",
  userAgent: "Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0",
  requisicaoId: "r-1",
  ...(extras.cookieAntigo && { cookieAntigo: extras.cookieAntigo }),
});

describe("aceitar convite (CA1.2, CA2.5, CA4.2, CA4.3)", () => {
  it("a conta fica ativa com a senha nova, o link deixa de valer e a pessoa já entra", async () => {
    const pessoa = await convidado();
    const token = await link(pessoa.id, "convite");

    const resultado = await servico.aceitarConvite(pedido(token, SENHA));

    expect(resultado.usuario).toMatchObject({ id: pessoa.id, situacao: "ativo" });
    expect(resultado.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(resultado.csrfToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const depois = await prisma().usuario.findUniqueOrThrow({ where: { id: pessoa.id } });
    expect(depois.situacao).toBe("ativo");
    expect(depois.ultimoAcesso).toEqual(new Date(agora));
    expect(await verificarHash(SENHA, depois.senhaHash ?? "")).toBe(true);
    expect(await prisma().sessao.count({ where: { usuarioId: pessoa.id } })).toBe(1);
    expect(await falhaDe(servico.aceitarConvite(pedido(token, SENHA)))).toBeInstanceOf(ErroLinkInvalido);
  });

  it("grava a atividade `convite_aceito`, sem nome, e-mail, senha nem link", async () => {
    const pessoa = await convidado();
    const token = await link(pessoa.id, "convite");

    await servico.aceitarConvite(pedido(token, SENHA));

    const linha = await prisma().atividade.findFirstOrThrow({
      where: { usuarioId: pessoa.id, acao: "convite_aceito" },
    });
    expect(linha.ip).toBe("203.0.113.7");
    const texto = JSON.stringify(linha);
    for (const segredo of [pessoa.email ?? "x@", pessoa.nome ?? "x@", SENHA, token])
      expect(texto).not.toContain(segredo);
  });

  it("o 'Manter conectado' vale 30 dias, e a sessão do cookie antigo é apagada", async () => {
    const pessoa = await convidado();
    const token = await link(pessoa.id, "convite");
    const antiga = await prisma().$transaction((tx) =>
      criarSessao(tx, {
        usuarioId: pessoa.id,
        lembrar: false,
        userAgent: undefined,
        ip: undefined,
        agora: new Date(agora),
        configuracao: configuracao.sessao,
      }),
    );

    const resultado = await servico.aceitarConvite(
      pedido(token, SENHA, { manterConectado: true, cookieAntigo: antiga.token }),
    );

    expect(resultado.sessao.expiraEm.getTime() - agora).toBe(30 * DIA);
    expect(await prisma().sessao.count({ where: { id: antiga.sessao.id } })).toBe(0);
  });

  it("duas abas ao mesmo tempo: só uma tem sucesso, a outra recebe link_invalido", async () => {
    const pessoa = await convidado();
    const token = await link(pessoa.id, "convite");

    const resultados = await Promise.all([
      falhaDe(servico.aceitarConvite(pedido(token, SENHA))),
      falhaDe(servico.aceitarConvite(pedido(token, SENHA))),
    ]);

    expect(resultados.filter((r) => r === null)).toHaveLength(1);
    expect(resultados.filter((r) => r instanceof ErroLinkInvalido)).toHaveLength(1);
    expect(await prisma().sessao.count({ where: { usuarioId: pessoa.id } })).toBe(1);
  });

  it("reenviar o convite enquanto a pessoa aceita o link antigo: nunca os dois valem (CA4.3, 20 rodadas)", async () => {
    const usuarios = criarServicoDeUsuarios({
      banco: prisma(),
      relogio,
      configuracao,
      email,
      ligacoes: ligacoesDaAdmin(configuracao.urlDaAdmin),
      seguranca: criarLogDeSeguranca(pino({ level: "silent" })),
      filaDeEnvio,
    });
    const quemReenvia = await criarUsuarioNoBanco(prisma(), { papel: "admin", senhaHash: hashDaSenha });

    for (let rodada = 0; rodada < 20; rodada++) {
      const pessoa = await convidado();
      const antigo = await link(pessoa.id, "convite");

      const [aceite, reenvio] = await Promise.allSettled([
        servico.aceitarConvite(pedido(antigo, NOVA_SENHA)),
        usuarios.reenviarConvite({ id: pessoa.id, por: quemReenvia.id, ip: undefined }),
      ]);

      // Ou o aceite venceu (conta ativa, uma sessão, nenhum convite vivo e o reenvio recusado), ou o reenvio
      // venceu (o link antigo morreu, a pessoa segue convidada com um só convite vivo e nenhuma sessão).
      const depois = await prisma().usuario.findUniqueOrThrow({ where: { id: pessoa.id } });
      const vivos = await prisma().token.count({
        where: { usuarioId: pessoa.id, tipo: "convite", usadoEm: null, invalidadoEm: null },
      });
      const sessoes = await prisma().sessao.count({ where: { usuarioId: pessoa.id } });
      expect([
        ["ok", "ErroAcaoNaoPermitida", "ativo", 0, 1],
        ["ErroLinkInvalido", "ok", "convidado", 1, 0],
      ]).toContainEqual([desfecho(aceite), desfecho(reenvio), depois.situacao, vivos, sessoes]);
    }
  }, 90_000);

  it("o aceite chega primeiro à linha da pessoa e o reenvio espera atrás dele: o reenvio é recusado (CA4.3, ordem forçada)", async () => {
    // Sem a barreira, o reenvio vence quase sempre (o aceite calcula o hash antes de travar). Aqui o teste segura a
    // linha da pessoa numa transação própria; o aceite (já com o hash pronto) para na trava, e só DEPOIS o reenvio
    // chega e para atrás dele. Liberada a trava, o PostgreSQL entrega a linha na ordem de chegada.
    const usuarios = criarServicoDeUsuarios({
      banco: prisma(),
      relogio,
      configuracao,
      email,
      ligacoes: ligacoesDaAdmin(configuracao.urlDaAdmin),
      seguranca: criarLogDeSeguranca(pino({ level: "silent" })),
      filaDeEnvio,
    });
    const quemReenvia = await criarUsuarioNoBanco(prisma(), { papel: "admin", senhaHash: hashDaSenha });
    const pessoa = await convidado();
    const antigo = await link(pessoa.id, "convite");
    const esperandoTrava = async (quantos: number) => {
      await vi.waitFor(
        async () => {
          const [linha] = await prisma().$queryRaw<{ esperando: bigint }[]>`
            SELECT count(*) AS esperando FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`;
          expect(Number(linha?.esperando ?? 0)).toBeGreaterThanOrEqual(quantos);
        },
        { timeout: 10_000, interval: 10 },
      );
    };
    let travada!: () => void;
    const linhaTravada = new Promise<void>((resolver) => {
      travada = resolver;
    });
    let soltar!: () => void;
    const aSoltar = new Promise<void>((resolver) => {
      soltar = resolver;
    });
    const barreira = prisma().$transaction(async (tx) => {
      await tx.$executeRaw`SELECT 1 FROM usuario WHERE id = ${pessoa.id}::uuid FOR UPDATE`;
      travada();
      await aSoltar;
    });
    await linhaTravada;

    const aceite = falhaDe(servico.aceitarConvite(pedido(antigo, NOVA_SENHA)));
    await esperandoTrava(1);
    const reenvio = falhaDe(usuarios.reenviarConvite({ id: pessoa.id, por: quemReenvia.id, ip: undefined }));
    await esperandoTrava(2);
    soltar();
    await barreira;

    expect(await aceite).toBeNull();
    expect((await reenvio)?.constructor.name).toBe("ErroAcaoNaoPermitida");
    const depois = await prisma().usuario.findUniqueOrThrow({ where: { id: pessoa.id } });
    expect(depois.situacao).toBe("ativo");
    expect(
      await prisma().token.count({
        where: { usuarioId: pessoa.id, tipo: "convite", usadoEm: null, invalidadoEm: null },
      }),
    ).toBe(0);
    expect(await prisma().sessao.count({ where: { usuarioId: pessoa.id } })).toBe(1);
  }, 30_000);
});

describe("link inválido: a mesma resposta, sem calcular hash (CA2.5, CA2.9, CA5.9)", () => {
  async function casos() {
    const usado = await convidado();
    const tokenUsado = await link(usado.id, "convite");
    await servico.aceitarConvite(pedido(tokenUsado, SENHA));
    const vencida = await convidado();
    const tokenVencido = await link(vencida.id, "convite", { validadeMs: MINUTO });
    const doutroTipo = await ativo();
    const tokenDeRedefinir = await link(doutroTipo.id, "redefinir_senha");
    const desativado = await convidado();
    const tokenDoDesativado = await link(desativado.id, "convite");
    await prisma().usuario.update({
      where: { id: desativado.id },
      data: { situacao: "desativado", senhaHash: hashDaSenha },
    });
    const excluido = await convidado();
    const tokenDoExcluido = await link(excluido.id, "convite");
    await prisma().usuario.update({
      where: { id: excluido.id },
      data: { situacao: "excluido", nome: null, email: null, senhaHash: null, excluidoEm: new Date(agora) },
    });
    agora += 2 * MINUTO;
    return [
      ["já usado", tokenUsado],
      ["vencido", tokenVencido],
      ["de outro tipo (redefinição usada como convite)", tokenDeRedefinir],
      ["de pessoa desativada depois de emitido", tokenDoDesativado],
      ["de pessoa excluída", tokenDoExcluido],
      ["que nunca existiu", "A".repeat(43)],
      ["curto demais", "abc"],
      ["fora do formato", `${"A".repeat(42)}!`],
    ] as const;
  }

  it("todos recebem link_invalido, sem calcular hash e sem criar sessão", async () => {
    const lista = await casos();
    hashesCalculados = 0;

    const erros = await Promise.all(lista.map(([, token]) => falhaDe(servico.aceitarConvite(pedido(token, SENHA)))));

    for (const erro of erros) expect(erro).toBeInstanceOf(ErroLinkInvalido);
    expect(new Set(erros.map((e) => (e as Error).message)).size).toBe(1);
    expect(hashesCalculados).toBe(0);
  });

  it("a redefinição também: o link de convite não serve para redefinir", async () => {
    const pessoa = await convidado();
    const tokenDeConvite = await link(pessoa.id, "convite");

    const erro = await falhaDe(servico.redefinirSenha(pedido(tokenDeConvite, SENHA)));

    expect(erro).toBeInstanceOf(ErroLinkInvalido);
    expect(hashesCalculados).toBe(0);
  });
});

describe("senha que não cumpre as regras NÃO consome o link (CA2.1, CA5.9)", () => {
  it.each([
    ["curta", "Ab1"],
    ["só letras", "Cavaloazulluaabc"],
    ["só números", "1234567890123"],
    ["comum", "Abcdef123456"],
    ["longa demais", `A1${"b".repeat(200)}`],
  ])("senha %s: 400 no campo senha, sem hash, e o link continua valendo", async (_caso, ruim) => {
    const pessoa = await convidado();
    const token = await link(pessoa.id, "convite");

    const erro = await falhaDe(servico.aceitarConvite(pedido(token, ruim)));

    expect(erro).toBeInstanceOf(ErroDeValidacao);
    expect((erro as ErroDeValidacao).campos).toHaveProperty("senha");
    expect(hashesCalculados).toBe(0);
    const depois = await servico.aceitarConvite(pedido(token, SENHA));
    expect(depois.usuario.id).toBe(pessoa.id);
  });

  it("senha igual ao e-mail da pessoa é recusada", async () => {
    const pessoa = await convidado();
    const token = await link(pessoa.id, "convite");

    const erro = await falhaDe(servico.aceitarConvite(pedido(token, pessoa.email ?? "")));

    expect(erro).toBeInstanceOf(ErroDeValidacao);
  });

  it("fila de hash cheia (503): o link não é consumido", async () => {
    const pessoa = await convidado();
    const token = await link(pessoa.id, "convite");
    const cheia = new FilaDeHash({ concorrencia: 1, hashesPorSegundo: 100, relogio, maximoNaFila: 0 });
    montar({ filaDeHash: cheia });
    let liberar!: () => void;
    const ocupada = cheia.executar(
      () =>
        new Promise<void>((resolver) => {
          liberar = resolver;
        }),
    );

    const erro = await falhaDe(servico.aceitarConvite(pedido(token, SENHA)));
    liberar();
    await ocupada;

    expect(erro).toBeInstanceOf(ErroIndisponivel);
    montar();
    expect((await servico.aceitarConvite(pedido(token, SENHA))).usuario.id).toBe(pessoa.id);
  });
});

describe("redefinir senha (CA1.6, CA1.6b, CA1.11b, CA7.10)", () => {
  it("troca a senha, encerra as outras sessões, invalida os outros links e a pessoa já entra", async () => {
    const pessoa = await ativo();
    const outraSessao = await prisma().$transaction((tx) =>
      criarSessao(tx, {
        usuarioId: pessoa.id,
        lembrar: false,
        userAgent: undefined,
        ip: undefined,
        agora: new Date(agora),
        configuracao: configuracao.sessao,
      }),
    );
    await link(pessoa.id, "redefinir_senha");
    const segundo = await link(pessoa.id, "redefinir_senha");

    const resultado = await servico.redefinirSenha(pedido(segundo, NOVA_SENHA));

    const depois = await prisma().usuario.findUniqueOrThrow({ where: { id: pessoa.id } });
    expect(await verificarHash(NOVA_SENHA, depois.senhaHash ?? "")).toBe(true);
    expect(await verificarHash(SENHA, depois.senhaHash ?? "")).toBe(false);
    expect(await prisma().sessao.count({ where: { id: outraSessao.sessao.id } })).toBe(0);
    expect(await prisma().sessao.count({ where: { id: resultado.sessao.id } })).toBe(1);
    expect(await prisma().sessao.count({ where: { usuarioId: pessoa.id } })).toBe(1);
    // O primeiro link (pedido antes) morreu quando o segundo foi emitido; um terceiro, vivo, morre ao usar o segundo.
    const terceiro = await link(pessoa.id, "redefinir_senha");
    await servico.redefinirSenha(pedido(terceiro, "Girafa-Roxa-4Mar"));
    expect(await falhaDe(servico.redefinirSenha(pedido(segundo, NOVA_SENHA)))).toBeInstanceOf(ErroLinkInvalido);
  });

  it("dois links vivos: usar um faz o outro morrer (CA1.6b)", async () => {
    const pessoa = await ativo();
    await link(pessoa.id, "redefinir_senha");
    // Dois pedidos em instantes diferentes e AMBOS vivos: o segundo emite sem invalidar o primeiro se o
    // primeiro já tiver sido usado; aqui o segundo invalida o primeiro, então emitimos direto no banco.
    const b = await prisma().$transaction(async (tx) => {
      const { token } = await emitirToken(tx, {
        usuarioId: pessoa.id,
        tipo: "redefinir_senha",
        validadeMs: HORA,
        agora: new Date(agora),
      });
      return token;
    });

    await servico.redefinirSenha(pedido(b, NOVA_SENHA));

    expect(
      await prisma().token.count({
        where: { usuarioId: pessoa.id, tipo: "redefinir_senha", usadoEm: null, invalidadoEm: null },
      }),
    ).toBe(0);
  });

  it("cancela a troca de e-mail pendente: o link de confirmação deixa de valer (RN15, CA1.6b)", async () => {
    // Quem roubou a senha pede a troca para um e-mail dele; a dona recebe o aviso e redefine a senha.
    const pessoa = await ativo();
    await link(pessoa.id, "trocar_email");
    const token = await link(pessoa.id, "redefinir_senha");

    await servico.redefinirSenha(pedido(token, NOVA_SENHA));

    expect(
      await prisma().token.count({
        where: { usuarioId: pessoa.id, tipo: "trocar_email", usadoEm: null, invalidadoEm: null },
      }),
    ).toBe(0);
  });

  it("funciona com a conta bloqueada e desbloqueia (CA1.11b)", async () => {
    const pessoa = await ativo({
      tentativasFalhas: 5,
      primeiraFalhaEm: new Date(agora),
      bloqueadoAte: new Date(agora + 15 * MINUTO),
    });
    const token = await link(pessoa.id, "redefinir_senha");

    await servico.redefinirSenha(pedido(token, NOVA_SENHA));

    const depois = await prisma().usuario.findUniqueOrThrow({ where: { id: pessoa.id } });
    expect(depois).toMatchObject({ tentativasFalhas: 0, primeiraFalhaEm: null, bloqueadoAte: null });
  });

  it("avisa 'sua senha foi alterada' DEPOIS da resposta (o envio nem precisa ter terminado), e grava `senha_redefinida` sem dado pessoal", async () => {
    // Um envio que só termina quando o teste manda: a resposta da redefinição não pode esperar por ele.
    let liberar!: () => void;
    let comecou!: () => void;
    const envioComecou = new Promise<void>((resolver) => {
      comecou = resolver;
    });
    const enviadas: { para: string; assunto: string }[] = [];
    const lento: EmailSender = {
      enviar: (mensagem) => {
        comecou();
        return new Promise<void>((resolver) => {
          liberar = () => {
            enviadas.push({ para: mensagem.para, assunto: mensagem.assunto });
            resolver();
          };
        });
      },
    };
    montar({ email: lento });
    const pessoa = await ativo();
    const token = await link(pessoa.id, "redefinir_senha");

    const resultado = await servico.redefinirSenha(pedido(token, NOVA_SENHA));

    expect(resultado.usuario.id).toBe(pessoa.id);
    expect(enviadas).toHaveLength(0);
    await envioComecou;
    liberar();
    await filaDeEnvio.esvaziar(5000);
    expect(enviadas).toEqual([{ para: pessoa.email, assunto: "Sua senha da administração Falcão foi alterada" }]);
    const linha = await prisma().atividade.findFirstOrThrow({
      where: { usuarioId: pessoa.id, acao: "senha_redefinida" },
    });
    expect(JSON.stringify(linha)).not.toContain(pessoa.email ?? "x@");
  });

  it("e-mail fora do ar: a redefinição funciona igual e a falha vai para o log de segurança, sem o endereço", async () => {
    const falha: EmailSender = { enviar: () => Promise.reject(new Error("fora do ar para quem@exemplo.com")) };
    montar({ email: falha });
    const pessoa = await ativo();
    const token = await link(pessoa.id, "redefinir_senha");

    const resultado = await servico.redefinirSenha(pedido(token, NOVA_SENHA));
    await filaDeEnvio.esvaziar(5000);

    expect(resultado.usuario.id).toBe(pessoa.id);
    expect(logDeSeguranca.join("")).toContain("email_falhou");
    expect(logDeSeguranca.join("")).not.toContain("quem@exemplo.com");
  });

  it("um link de redefinição de pessoa desativada não vale", async () => {
    const pessoa = await ativo();
    const token = await link(pessoa.id, "redefinir_senha");
    await prisma().usuario.update({ where: { id: pessoa.id }, data: { situacao: "desativado" } });

    expect(await falhaDe(servico.redefinirSenha(pedido(token, NOVA_SENHA)))).toBeInstanceOf(ErroLinkInvalido);
  });
});

describe("ao mesmo tempo da desativação (CA4.11)", () => {
  it.each(["aceitarConvite", "redefinirSenha"] as const)(
    "%s e desativar juntos: sem erro 500 e nenhuma sessão sobra, nem depois de reativar (20 rodadas)",
    async (metodo) => {
      for (let rodada = 0; rodada < 20; rodada++) {
        const pessoa = metodo === "aceitarConvite" ? await convidado() : await ativo();
        const token = await link(pessoa.id, metodo === "aceitarConvite" ? "convite" : "redefinir_senha");
        const desativar = prisma().$transaction(async (tx) => {
          await tx.usuario.update({
            where: { id: pessoa.id },
            data: { situacao: "desativado", senhaHash: hashDaSenha },
          });
          await tx.sessao.deleteMany({ where: { usuarioId: pessoa.id } });
        });

        const [resultado] = await Promise.allSettled([servico[metodo](pedido(token, NOVA_SENHA)), desativar]);
        await prisma().usuario.update({
          where: { id: pessoa.id },
          data: { situacao: "ativo", senhaHash: hashDaSenha },
        });

        expect(["ok", "ErroLinkInvalido"]).toContain(desfecho(resultado));
        expect(await prisma().sessao.count({ where: { usuarioId: pessoa.id } })).toBe(0);
      }
    },
    90_000,
  );
});

describe("esqueci a senha (CA5.2, CA6.2, CA7.2, CA1.11b)", () => {
  it("responde sem tocar no banco nem no e-mail: o trabalho só é agendado", () => {
    const parada = new FilaDeTarefas({
      concorrencia: 0,
      maximoPorFaixa: { avisos: 100, esqueci: 20 },
      relogio: () => agora,
    });
    montar({ filaDoBanco: parada });
    consultas.zerar();

    servico.esqueciSenha({ email: "qualquer@exemplo.com", ip: "203.0.113.7", requisicaoId: "r-1" });

    expect(consultas.total()).toBe(0);
    expect(email.enviadas).toHaveLength(0);
  });

  it("manda o link de redefinição a quem existe (com o link no corpo) e nada a quem não existe", async () => {
    const pessoa = await ativo();

    servico.esqueciSenha({ email: pessoa.email ?? "", ip: "203.0.113.7", requisicaoId: "r-1" });
    servico.esqueciSenha({ email: "ninguem@exemplo.com", ip: "203.0.113.7", requisicaoId: "r-2" });
    await filaDoBanco.esvaziar(5000);
    await filaDeEnvio.esvaziar(5000);

    expect(email.enviadas).toHaveLength(1);
    expect(email.enviadas[0]).toMatchObject({
      para: pessoa.email,
      assunto: "Redefinição de senha da administração Falcão",
    });
    expect(email.enviadas[0]?.texto).toMatch(/redefinir-senha#token=[A-Za-z0-9_-]{43}/);
  });

  it("o e-mail vale com espaços e maiúsculas, e funciona também para conta bloqueada", async () => {
    const pessoa = await ativo({ tentativasFalhas: 5, bloqueadoAte: new Date(agora + 15 * MINUTO) });

    servico.esqueciSenha({ email: `  ${(pessoa.email ?? "").toUpperCase()} `, ip: undefined, requisicaoId: undefined });
    await filaDoBanco.esvaziar(5000);
    await filaDeEnvio.esvaziar(5000);

    expect(email.enviadas).toHaveLength(1);
  });

  it.each([
    ["convite pendente", () => convidado()],
    ["desativada", () => ativo({ situacao: "desativado" })],
  ])("conta com %s: nada é enviado", async (_caso, criar) => {
    const pessoa = await criar();

    servico.esqueciSenha({ email: pessoa.email ?? "", ip: undefined, requisicaoId: undefined });
    await filaDoBanco.esvaziar(5000);
    await filaDeEnvio.esvaziar(5000);

    expect(email.enviadas).toHaveLength(0);
  });

  it("no máximo 3 pedidos por hora por e-mail: o quarto não manda nada", async () => {
    const pessoa = await ativo();

    for (let i = 0; i < 4; i++) {
      servico.esqueciSenha({ email: pessoa.email ?? "", ip: undefined, requisicaoId: undefined });
      await filaDoBanco.esvaziar(5000);
      await filaDeEnvio.esvaziar(5000);
    }

    expect(email.enviadas).toHaveLength(3);
  });

  it("passada uma hora, volta a aceitar", async () => {
    const pessoa = await ativo();
    for (let i = 0; i < 3; i++) {
      servico.esqueciSenha({ email: pessoa.email ?? "", ip: undefined, requisicaoId: undefined });
      await filaDoBanco.esvaziar(5000);
    }
    agora += HORA + 1;

    servico.esqueciSenha({ email: pessoa.email ?? "", ip: undefined, requisicaoId: undefined });
    await filaDoBanco.esvaziar(5000);
    await filaDeEnvio.esvaziar(5000);

    expect(email.enviadas).toHaveLength(4);
  });

  it("10 pedidos ao mesmo tempo geram no máximo 3 e-mails", async () => {
    const pessoa = await ativo();

    for (let i = 0; i < 10; i++)
      servico.esqueciSenha({ email: pessoa.email ?? "", ip: undefined, requisicaoId: undefined });
    await filaDoBanco.esvaziar(10_000);
    await filaDeEnvio.esvaziar(10_000);

    // A trava da pessoa enfileira os pedidos: os três primeiros emitem, os outros sete batem no limite.
    expect(email.enviadas).toHaveLength(3);
    expect(
      await prisma().token.count({
        where: { usuarioId: pessoa.id, tipo: "redefinir_senha", usadoEm: null, invalidadoEm: null },
      }),
    ).toBe(1);
  });

  it("e-mail fora do ar: nada quebra, e a falha vai para o log de segurança sem o endereço (CA6.2)", async () => {
    const falha: EmailSender = { enviar: () => Promise.reject(new Error("fora do ar para ela@exemplo.com")) };
    montar({ email: falha });
    const pessoa = await ativo();

    servico.esqueciSenha({ email: pessoa.email ?? "", ip: undefined, requisicaoId: undefined });
    await filaDoBanco.esvaziar(5000);
    await filaDeEnvio.esvaziar(5000);

    expect(logDeSeguranca.join("")).toContain("email_falhou");
    expect(logDeSeguranca.join("")).not.toContain(pessoa.email ?? "x@");
  });

  it("o token emitido é guardado só como hash, e o link do e-mail abre a redefinição", async () => {
    const pessoa = await ativo();
    servico.esqueciSenha({ email: pessoa.email ?? "", ip: undefined, requisicaoId: undefined });
    await filaDoBanco.esvaziar(5000);
    await filaDeEnvio.esvaziar(5000);
    const token = /#token=([A-Za-z0-9_-]{43})/.exec(email.enviadas[0]?.texto ?? "")?.[1] ?? "";

    const guardado = await prisma().token.findFirstOrThrow({
      where: { usuarioId: pessoa.id, tipo: "redefinir_senha" },
    });
    const resultado = await servico.redefinirSenha(pedido(token, NOVA_SENHA));

    expect(guardado.hash).toBe(hashDoToken(token));
    expect(JSON.stringify(guardado)).not.toContain(token);
    expect(resultado.usuario.id).toBe(pessoa.id);
  });
});

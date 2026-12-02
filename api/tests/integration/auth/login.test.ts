// Login no PostgreSQL real (spec 002, T009; RN11, RN12, RN24, RN25, RN28; CA1.3, CA3.3, CA3.9, CA4.5,
// CA4.6, CA4.10, CA5.1, CA7.1, CA7.3, CA7.5, CA7.7, CA7.10): credenciais, bloqueio (inclusive para
// e-mail que não existe), hash falso em todo caminho sem hash válido, tentativa reservada ANTES do
// hash, sessão nova, zerar a contagem, aviso depois da resposta e atividade sem dado pessoal.
import { Writable } from "node:stream";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { configuracaoDeTeste } from "../../unit/app/apoio-app.js";
import { criarAvisos } from "../../../src/modules/auth/avisos.js";
import { FilaDeHash } from "../../../src/modules/auth/fila-de-hash.js";
import { criarServicoDeLogin, type ServicoDeLogin } from "../../../src/modules/auth/login.js";
import { criarHashFalso, gerarHash } from "../../../src/modules/auth/senha.js";
import { criarSessao } from "../../../src/modules/auth/sessoes.js";
import { hashDoToken } from "../../../src/modules/auth/tokens.js";
import { ligacoesDaAdmin } from "../../../src/modules/email/modelos.js";
import { EmailDeMemoria } from "../../../src/modules/email/memoria.js";
import type { EmailSender } from "../../../src/modules/email/email.js";
import { FilaDeTarefas } from "../../../src/modules/email/fila-de-tarefas.js";
import { criarLogDeSeguranca } from "../../../src/modules/seguranca/seguranca.js";
import { derivarSubchaves } from "../../../src/plugins/csrf.js";
import { mascarar } from "../../../src/plugins/logs.js";
import {
  ErroContaBloqueada,
  ErroContaDesativada,
  ErroCredenciaisInvalidas,
  ErroIndisponivel,
} from "../../../src/shared/erros.js";
import { criarBanco, type Banco } from "../../../src/shared/banco.js";
import { criarBancoDoArquivo, type BancoDoArquivo } from "../../apoio/banco.js";
import { AGORA_DE_TESTE, criarUsuarioNoBanco } from "../../apoio/fabricas.js";

const SENHA = "Cavalo-Azul-7Lua";
const MINUTO = 60 * 1000;
const configuracao = configuracaoDeTeste().acesso;
const subchaves = derivarSubchaves(configuracao.segredo);

let doArquivo: BancoDoArquivo;
let banco: Banco;
let hashDaSenha: string;
let hashFalso: string;
let agora = AGORA_DE_TESTE.getTime();
let email: EmailDeMemoria;
let filaDeHash: FilaDeHash;
let filaDeTarefas: FilaDeTarefas;
let hashesCalculados = 0;
let servico: ServicoDeLogin;
let logDeSeguranca: string[];
let tentativasNovas = 0;

const prisma = () => banco.administracao;
const relogio = { agora: () => agora };

/** Conta quantas vezes o hash foi realmente calculado (CA4.5: no máximo cinco senhas avaliadas). */
class FilaQueConta extends FilaDeHash {
  override executar<T>(tarefa: () => Promise<T>, bilhete?: () => void): Promise<T> {
    hashesCalculados += 1;
    return super.executar(tarefa, bilhete);
  }
}

function montar(ajustes: { filaDeHash?: FilaDeHash; email?: EmailSender; filaDoBanco?: FilaDeTarefas } = {}) {
  email = new EmailDeMemoria();
  filaDeHash = new FilaQueConta({ concorrencia: 2, hashesPorSegundo: 100, relogio });
  filaDeTarefas = new FilaDeTarefas({
    concorrencia: 5,
    maximoPorFaixa: { avisos: 100, esqueci: 20 },
    relogio: () => agora,
  });
  // A fila do banco (registros em `atividade`) pode ser trocada por uma que recusa tudo.
  const filaDoBanco = ajustes.filaDoBanco ?? filaDeTarefas;
  logDeSeguranca = [];
  const destino = new Writable({
    write(pedaco: Buffer, _codificacao, pronto) {
      logDeSeguranca.push(pedaco.toString("utf8"));
      pronto();
    },
  });
  const logger = pino({ level: "info", formatters: { log: (o) => mascarar(o) as Record<string, unknown> } }, destino);
  const seguranca = criarLogDeSeguranca(logger);
  const avisos = criarAvisos({
    banco: prisma(),
    email: ajustes.email ?? email,
    filaDeEnvio: filaDeTarefas,
    filaDoBanco,
    ligacoes: ligacoesDaAdmin(configuracao.urlDaAdmin),
    configuracao,
    relogio,
    seguranca,
  });
  servico = criarServicoDeLogin({
    banco: prisma(),
    relogio,
    configuracao,
    filaDeHash: ajustes.filaDeHash ?? filaDeHash,
    hashFalso,
    chaveCsrf: subchaves.csrf,
    chaveDoEmail: subchaves.email,
    seguranca,
    avisos,
    filaDeTarefas: filaDoBanco,
    limpeza: {
      contarTentativaNova: () => {
        tentativasNovas += 1;
      },
    },
  });
}

beforeAll(async () => {
  doArquivo = await criarBancoDoArquivo();
  banco = criarBanco({ url: doArquivo.url, conexoes: { publico: 2, administracao: 5 } });
  [hashDaSenha, hashFalso] = await Promise.all([gerarHash(SENHA), criarHashFalso()]);
});
afterAll(async () => {
  await banco.fechar();
  await doArquivo.apagar();
});
beforeEach(async () => {
  agora = AGORA_DE_TESTE.getTime();
  hashesCalculados = 0;
  // O contador de e-mails desconhecidos é compartilhado pelo arquivo: cada teste começa do zero.
  await prisma().tentativaDesconhecida.deleteMany();
  montar();
});

const pessoa = (ajustes: Parameters<typeof criarUsuarioNoBanco>[1] = {}) =>
  criarUsuarioNoBanco(prisma(), { senhaHash: hashDaSenha, ...ajustes });

const entrar = (
  emailDoLogin: string,
  senha: string,
  extras: { manterConectado?: boolean; cookieAntigo?: string } = {},
) =>
  servico.entrar({
    email: emailDoLogin,
    senha,
    manterConectado: extras.manterConectado ?? false,
    ip: "203.0.113.7",
    userAgent: "Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0",
    requisicaoId: "r-1",
    ...(extras.cookieAntigo && { cookieAntigo: extras.cookieAntigo }),
  });

const falhaDe = (promessa: Promise<unknown>) =>
  promessa.then(
    () => null,
    (erro: unknown) => erro,
  );

describe("login com credenciais certas (CA1.3)", () => {
  it("devolve a pessoa, a sessão, o cookie e o token CSRF, e grava o último acesso", async () => {
    const usuario = await pessoa();

    const resultado = await entrar(usuario.email ?? "", SENHA);

    expect(resultado.usuario).toMatchObject({ id: usuario.id, papel: "editor", email: usuario.email });
    expect(resultado.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(resultado.csrfToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const depois = await prisma().usuario.findUniqueOrThrow({ where: { id: usuario.id } });
    expect(depois.ultimoAcesso).toEqual(new Date(agora));
    const sessao = await prisma().sessao.findUniqueOrThrow({ where: { id: resultado.sessao.id } });
    expect(sessao.tokenHash).toBe(hashDoToken(resultado.token));
    expect(sessao).toMatchObject({ navegador: "Firefox", sistema: "Linux", ip: "203.0.113.7" });
  });

  it("aceita o e-mail com espaços e maiúsculas", async () => {
    const usuario = await pessoa();

    const resultado = await entrar(`  ${(usuario.email ?? "").toUpperCase()} `, SENHA);

    expect(resultado.usuario.id).toBe(usuario.id);
  });

  it("'Manter conectado' dura 30 dias; sem ele, 8 horas", async () => {
    const usuario = await pessoa();

    const curta = await entrar(usuario.email ?? "", SENHA);
    const longa = await entrar(usuario.email ?? "", SENHA, { manterConectado: true });

    expect(curta.sessao.expiraEm.getTime() - agora).toBe(8 * 60 * MINUTO);
    expect(longa.sessao.expiraEm.getTime() - agora).toBe(30 * 24 * 60 * MINUTO);
    expect(longa.sessao.lembrar).toBe(true);
  });

  it("zera a contagem de erros", async () => {
    const usuario = await pessoa();
    for (let i = 0; i < 3; i++) await falhaDe(entrar(usuario.email ?? "", "errada"));

    await entrar(usuario.email ?? "", SENHA);

    const depois = await prisma().usuario.findUniqueOrThrow({ where: { id: usuario.id } });
    expect(depois).toMatchObject({ tentativasFalhas: 0, primeiraFalhaEm: null, bloqueadoAte: null });
  });

  it("grava atividade de login com o IP, sem nome, e-mail, senha nem token", async () => {
    const usuario = await pessoa();

    const resultado = await entrar(usuario.email ?? "", SENHA);

    const linha = await prisma().atividade.findFirstOrThrow({ where: { usuarioId: usuario.id, acao: "login" } });
    expect(linha.ip).toBe("203.0.113.7");
    const texto = JSON.stringify(linha);
    expect(texto).not.toContain(usuario.email ?? "x@");
    expect(texto).not.toContain(usuario.nome ?? "x@");
    expect(texto).not.toContain(resultado.token);
  });
});

describe("credenciais erradas: a resposta é a mesma em todos os casos (CA2.6, CA3.9, CA7.1)", () => {
  it("senha errada de conta que existe: ErroCredenciaisInvalidas, e conta como tentativa", async () => {
    const usuario = await pessoa();

    const erro = await falhaDe(entrar(usuario.email ?? "", "errada"));

    expect(erro).toBeInstanceOf(ErroCredenciaisInvalidas);
    const depois = await prisma().usuario.findUniqueOrThrow({ where: { id: usuario.id } });
    expect(depois.tentativasFalhas).toBe(1);
  });

  it("e-mail que não existe, convite pendente e desativado com senha errada: o mesmo erro, com UM hash cada", async () => {
    const convidado = await criarUsuarioNoBanco(prisma(), { situacao: "convidado" });
    const desativado = await pessoa({ situacao: "desativado" });
    const casos = ["ninguem@exemplo.com", convidado.email ?? "", desativado.email ?? ""];

    const erros: unknown[] = [];
    const calculos: number[] = [];
    for (const emailDoCaso of casos) {
      const antes = hashesCalculados;
      erros.push(await falhaDe(entrar(emailDoCaso, "senha-errada")));
      calculos.push(hashesCalculados - antes);
    }

    for (const erro of erros) expect(erro).toBeInstanceOf(ErroCredenciaisInvalidas);
    expect(new Set(erros.map((e) => (e as Error).message)).size).toBe(1);
    expect(calculos).toEqual([1, 1, 1]);
  });

  it("senha certa de convidado (sem senha) não entra", async () => {
    const convidado = await criarUsuarioNoBanco(prisma(), { situacao: "convidado" });

    const erro = await falhaDe(entrar(convidado.email ?? "", SENHA));

    expect(erro).toBeInstanceOf(ErroCredenciaisInvalidas);
    expect(await prisma().sessao.count({ where: { usuarioId: convidado.id } })).toBe(0);
  });

  it("desativado: com a senha certa é 'conta desativada'; com a errada, a resposta genérica", async () => {
    const desativado = await pessoa({ situacao: "desativado" });

    const certa = await falhaDe(entrar(desativado.email ?? "", SENHA));
    const errada = await falhaDe(entrar(desativado.email ?? "", "errada"));

    expect(certa).toBeInstanceOf(ErroContaDesativada);
    expect(errada).toBeInstanceOf(ErroCredenciaisInvalidas);
    expect(await prisma().sessao.count({ where: { usuarioId: desativado.id } })).toBe(0);
  });
});

describe("bloqueio (RN11, CA5.1, CA7.3)", () => {
  it("as cinco primeiras erradas dão 401; da sexta em diante, 423 SEM calcular hash, até com a senha certa", async () => {
    const usuario = await pessoa();
    const erros: unknown[] = [];
    for (let i = 0; i < 5; i++) erros.push(await falhaDe(entrar(usuario.email ?? "", "errada")));
    const antes = hashesCalculados;

    const sexta = await falhaDe(entrar(usuario.email ?? "", "errada"));
    const certaDuranteAPausa = await falhaDe(entrar(usuario.email ?? "", SENHA));

    for (const erro of erros) expect(erro).toBeInstanceOf(ErroCredenciaisInvalidas);
    expect(sexta).toBeInstanceOf(ErroContaBloqueada);
    expect(certaDuranteAPausa).toBeInstanceOf(ErroContaBloqueada);
    expect(hashesCalculados).toBe(antes);
  });

  it("e-mail que NÃO existe bloqueia do mesmo jeito (o bloqueio não revela quem existe)", async () => {
    const erros: unknown[] = [];
    for (let i = 0; i < 5; i++) erros.push(await falhaDe(entrar("fantasma@exemplo.com", "errada")));
    const antes = hashesCalculados;

    const sexta = await falhaDe(entrar("fantasma@exemplo.com", "errada"));

    for (const erro of erros) expect(erro).toBeInstanceOf(ErroCredenciaisInvalidas);
    expect(sexta).toBeInstanceOf(ErroContaBloqueada);
    expect(hashesCalculados).toBe(antes);
  });

  it("a resposta 423 é igual para e-mail que existe e que não existe", async () => {
    const usuario = await pessoa();
    for (let i = 0; i < 5; i++) {
      await falhaDe(entrar(usuario.email ?? "", "errada"));
      await falhaDe(entrar("fantasma@exemplo.com", "errada"));
    }

    const deQuemExiste = await falhaDe(entrar(usuario.email ?? "", "errada"));
    const deQuemNaoExiste = await falhaDe(entrar("fantasma@exemplo.com", "errada"));

    expect(deQuemExiste).toBeInstanceOf(ErroContaBloqueada);
    expect(deQuemNaoExiste).toBeInstanceOf(ErroContaBloqueada);
    expect((deQuemExiste as Error).message).toBe((deQuemNaoExiste as Error).message);
  });

  it("o bloqueio vale pela chave do e-mail, não por texto: maiúsculas e espaços caem no mesmo contador", async () => {
    for (let i = 0; i < 5; i++)
      await falhaDe(entrar(i % 2 ? "  FANTASMA@exemplo.com" : "fantasma@exemplo.com ", "errada"));

    expect(await falhaDe(entrar("fantasma@EXEMPLO.com", "errada"))).toBeInstanceOf(ErroContaBloqueada);
  });

  it("a tabela de desconhecidos guarda só o HMAC, nunca o e-mail", async () => {
    await falhaDe(entrar("segredo-do-fantasma@exemplo.com", "errada"));

    const linhas = await prisma().tentativaDesconhecida.findMany();
    expect(JSON.stringify(linhas)).not.toContain("segredo-do-fantasma");
    expect(linhas.every((linha) => /^[0-9a-f]{32,64}$/.test(linha.chave))).toBe(true);
  });

  it("passada a pausa de 15 minutos, volta a aceitar, e o login certo zera a contagem", async () => {
    const usuario = await pessoa();
    for (let i = 0; i < 5; i++) await falhaDe(entrar(usuario.email ?? "", "errada"));
    agora += 15 * MINUTO + 1;

    const resultado = await entrar(usuario.email ?? "", SENHA);

    expect(resultado.usuario.id).toBe(usuario.id);
    const depois = await prisma().usuario.findUniqueOrThrow({ where: { id: usuario.id } });
    expect(depois).toMatchObject({ tentativasFalhas: 0, bloqueadoAte: null });
  });

  it("erros fora da janela de 15 minutos não se somam", async () => {
    const usuario = await pessoa();
    for (let i = 0; i < 4; i++) await falhaDe(entrar(usuario.email ?? "", "errada"));
    agora += 15 * MINUTO + 1;

    const erro = await falhaDe(entrar(usuario.email ?? "", "errada"));

    expect(erro).toBeInstanceOf(ErroCredenciaisInvalidas);
    const depois = await prisma().usuario.findUniqueOrThrow({ where: { id: usuario.id } });
    expect(depois.tentativasFalhas).toBe(1);
  });

  it("oito senhas erradas ao mesmo tempo: todas contam, no máximo cinco são avaliadas (CA4.5)", async () => {
    const usuario = await pessoa();

    const resultados = await Promise.all(
      Array.from({ length: 8 }, () => falhaDe(entrar(usuario.email ?? "", "errada"))),
    );

    expect(resultados.filter((r) => r instanceof ErroCredenciaisInvalidas)).toHaveLength(5);
    expect(resultados.filter((r) => r instanceof ErroContaBloqueada)).toHaveLength(3);
    expect(hashesCalculados).toBe(5);
    const depois = await prisma().usuario.findUniqueOrThrow({ where: { id: usuario.id } });
    expect(depois.bloqueadoAte).not.toBeNull();
  });

  it("fila de hash cheia: 503 ANTES de tocar no banco, sem tentativa reservada e sem linha criada", async () => {
    const usuario = await pessoa();
    const cheia = new FilaDeHash({ concorrencia: 1, hashesPorSegundo: 8, relogio, maximoNaFila: 0 });
    montar({ filaDeHash: cheia });
    // Segura a única permissão numa promessa controlada à mão (sem timer): o login recebe 503.
    let liberar!: () => void;
    const ocupada = cheia.executar(
      () =>
        new Promise<void>((resolver) => {
          liberar = resolver;
        }),
    );
    const linhasAntes = await prisma().tentativaDesconhecida.count();

    const deQuemExiste = await falhaDe(entrar(usuario.email ?? "", SENHA));
    const deQuemNaoExiste = await falhaDe(entrar("novato@exemplo.com", SENHA));
    liberar();
    await ocupada;

    expect(deQuemExiste).toBeInstanceOf(ErroIndisponivel);
    expect(deQuemNaoExiste).toBeInstanceOf(ErroIndisponivel);
    const depois = await prisma().usuario.findUniqueOrThrow({ where: { id: usuario.id } });
    expect(depois.tentativasFalhas).toBe(0);
    expect(await prisma().tentativaDesconhecida.count()).toBe(linhasAntes);
  });

  it("só a primeira falha de cada e-mail desconhecido conta como tentativa nova para o teto da tabela (T015)", async () => {
    montar();
    const usuario = await pessoa();
    tentativasNovas = 0;

    await falhaDe(entrar("novato-do-teto@exemplo.com", "errada"));
    const naPrimeira = tentativasNovas;
    for (let i = 0; i < 6; i++) await falhaDe(entrar("novato-do-teto@exemplo.com", "errada"));
    await falhaDe(entrar(usuario.email ?? "", "errada"));

    expect(naPrimeira).toBe(1);
    expect(tentativasNovas).toBe(1);
  });

  it("rajada: com a fila de hash cheia só entram no banco os que têm vaga reservada; os outros recebem 503 sem tocar nele", async () => {
    // Capacidade: 1 permissão + 2 na fila = 3 vagas. Dez e-mails desconhecidos ao mesmo tempo.
    const pequena = new FilaQueConta({ concorrencia: 1, hashesPorSegundo: 100, relogio, maximoNaFila: 2 });
    montar({ filaDeHash: pequena });

    const resultados = await Promise.all(
      Array.from({ length: 10 }, (_, i) => falhaDe(entrar(`rajada${String(i)}@exemplo.com`, "errada"))),
    );

    expect(resultados.filter((r) => r instanceof ErroCredenciaisInvalidas)).toHaveLength(3);
    expect(resultados.filter((r) => r instanceof ErroIndisponivel)).toHaveLength(7);
    expect(await prisma().tentativaDesconhecida.count()).toBe(3);
    expect(hashesCalculados).toBe(3);
  });

  it("o 503 de porta cheia entra no log de segurança de forma amostrada (uma linha por segundo, com a contagem)", async () => {
    const cheia = new FilaDeHash({ concorrencia: 1, hashesPorSegundo: 8, relogio, maximoNaFila: 0 });
    montar({ filaDeHash: cheia });
    let liberar!: () => void;
    const ocupada = cheia.executar(
      () =>
        new Promise<void>((resolver) => {
          liberar = resolver;
        }),
    );

    for (let i = 0; i < 5; i++) await falhaDe(entrar("novato@exemplo.com", SENHA));
    agora += 1500;
    await falhaDe(entrar("novato@exemplo.com", SENHA));
    liberar();
    await ocupada;

    const linhas = logDeSeguranca
      .join("")
      .split("\n")
      .filter((linha) => linha.includes("hash_sem_vaga"));
    expect(linhas).toHaveLength(2);
    expect(JSON.parse(linhas[1] ?? "{}")).toMatchObject({ evento: "hash_sem_vaga", quantidade: 5 });
    expect(JSON.parse(linhas[0] ?? "{}")).toMatchObject({ quantidade: 1 });
  });

  it("se o 503 vier DEPOIS da reserva (corrida pela última vaga), a tentativa volta e a linha de e-mail desconhecido some", async () => {
    // A checagem prévia vê vaga, mas `executar` recusa: o caso raro da corrida.
    class FilaQueSeArrepende extends FilaDeHash {
      override reservarVaga() {
        return () => undefined;
      }
      override executar<T>(): Promise<T> {
        return Promise.reject(new ErroIndisponivel(1));
      }
    }
    const usuario = await pessoa();
    montar({ filaDeHash: new FilaQueSeArrepende({ concorrencia: 1, hashesPorSegundo: 8, relogio }) });

    const deQuemExiste = await falhaDe(entrar(usuario.email ?? "", SENHA));
    const deQuemNaoExiste = await falhaDe(entrar("novato@exemplo.com", SENHA));

    expect(deQuemExiste).toBeInstanceOf(ErroIndisponivel);
    expect(deQuemNaoExiste).toBeInstanceOf(ErroIndisponivel);
    const depois = await prisma().usuario.findUniqueOrThrow({ where: { id: usuario.id } });
    expect(depois).toMatchObject({ tentativasFalhas: 0, bloqueadoAte: null });
    expect(await prisma().tentativaDesconhecida.count()).toBe(0);
  });

  it("a devolução mantém a linha de e-mail desconhecido que já tinha outras falhas", async () => {
    class FilaQueSeArrepende extends FilaDeHash {
      override reservarVaga() {
        return () => undefined;
      }
      override executar<T>(): Promise<T> {
        return Promise.reject(new ErroIndisponivel(1));
      }
    }
    await falhaDe(entrar("novato@exemplo.com", "errada"));
    await falhaDe(entrar("novato@exemplo.com", "errada"));
    montar({ filaDeHash: new FilaQueSeArrepende({ concorrencia: 1, hashesPorSegundo: 8, relogio }) });

    await falhaDe(entrar("novato@exemplo.com", "errada"));

    const linhas = await prisma().tentativaDesconhecida.findMany();
    expect(linhas).toHaveLength(1);
    expect(linhas[0]?.falhas).toBe(2);
  });
});

describe("quando gravar a atividade falha", () => {
  it("o login responde igual (credenciais inválidas) e o log de segurança registra `atividade_falhou`", async () => {
    const usuario = await pessoa();
    // Um gatilho que recusa só o registro `login_falha`, para forçar a falha da gravação.
    await prisma().$executeRaw`
      CREATE FUNCTION recusar_login_falha() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'recusado para o teste'; END $$`;
    await prisma().$executeRaw`
      CREATE TRIGGER recusar_login_falha BEFORE INSERT ON atividade
      FOR EACH ROW WHEN (NEW.acao = 'login_falha') EXECUTE FUNCTION recusar_login_falha()`;
    try {
      const erro = await falhaDe(entrar(usuario.email ?? "", "errada"));
      await filaDeTarefas.esvaziar(5000);

      expect(erro).toBeInstanceOf(ErroCredenciaisInvalidas);
      expect(logDeSeguranca.join("")).toContain("atividade_falhou");
      expect(logDeSeguranca.join("")).not.toContain("recusado para o teste");
    } finally {
      await prisma().$executeRaw`DROP TRIGGER recusar_login_falha ON atividade`;
      await prisma().$executeRaw`DROP FUNCTION recusar_login_falha()`;
    }
  });
});

describe("aviso e registro do bloqueio (CA7.7, CA7.10)", () => {
  it("fila do banco cheia: o registro do BLOQUEIO ainda é gravado (é a trilha de auditoria); o da falha comum é descartado, com rastro no log", async () => {
    const usuario = await pessoa();
    const cheia = new FilaDeTarefas({
      concorrencia: 1,
      maximoPorFaixa: { avisos: 0, esqueci: 0 },
      relogio: () => agora,
    });
    montar({ filaDoBanco: cheia });

    for (let i = 0; i < 5; i++) await falhaDe(entrar(usuario.email ?? "", "errada"));
    await filaDeTarefas.esvaziar(5000);

    expect(await prisma().atividade.count({ where: { usuarioId: usuario.id, acao: "conta_bloqueada" } })).toBe(1);
    expect(await prisma().atividade.count({ where: { usuarioId: usuario.id, acao: "login_falha" } })).toBe(0);
    expect(logDeSeguranca.join("")).toContain("atividade_descartada");
  });

  it("o quinto erro grava UMA linha de atividade de bloqueio e manda UM aviso, depois da resposta", async () => {
    const usuario = await pessoa();
    for (let i = 0; i < 5; i++) await falhaDe(entrar(usuario.email ?? "", "errada"));
    await falhaDe(entrar(usuario.email ?? "", "errada"));
    await falhaDe(entrar(usuario.email ?? "", "errada"));
    await filaDeTarefas.esvaziar(5000);

    expect(await prisma().atividade.count({ where: { usuarioId: usuario.id, acao: "conta_bloqueada" } })).toBe(1);
    expect(await prisma().atividade.count({ where: { usuarioId: usuario.id, acao: "login_falha" } })).toBe(5);
    expect(email.enviadas).toHaveLength(1);
    expect(email.enviadas[0]).toMatchObject({ para: usuario.email });
    expect(email.enviadas[0]?.assunto).toBe("Sua conta da administração Falcão foi bloqueada por um tempo");
  });

  it("o login não espera o e-mail: responde com o envio ainda pendente", async () => {
    const usuario = await pessoa();
    let liberar!: () => void;
    let comecou!: () => void;
    const envioComecou = new Promise<void>((resolver) => {
      comecou = resolver;
    });
    const lento: EmailSender = {
      enviar: () => {
        comecou();
        return new Promise<void>((resolver) => {
          liberar = resolver;
        });
      },
    };
    montar({ email: lento });
    for (let i = 0; i < 4; i++) await falhaDe(entrar(usuario.email ?? "", "errada"));

    const quinta = await falhaDe(entrar(usuario.email ?? "", "errada"));

    expect(quinta).toBeInstanceOf(ErroCredenciaisInvalidas);
    // O envio só começa DEPOIS da resposta (a quinta tentativa já voltou com o erro).
    await envioComecou;
    liberar();
    await filaDeTarefas.esvaziar(5000);
  });

  it("e-mail desconhecido: nada vai para `atividade` nem para e-mail, só para o log de segurança", async () => {
    const antes = await prisma().atividade.count();
    for (let i = 0; i < 5; i++) await falhaDe(entrar("fantasma@exemplo.com", "errada"));
    await filaDeTarefas.esvaziar(5000);

    expect(await prisma().atividade.count()).toBe(antes);
    expect(email.enviadas).toHaveLength(0);
    const registros = logDeSeguranca.join("");
    expect(registros).toContain('"canal":"seguranca"');
    expect(registros).toContain("login_falhou");
  });

  it("a atividade de falha não leva nome nem e-mail; o log de segurança, só o identificador", async () => {
    const usuario = await pessoa();
    await falhaDe(entrar(usuario.email ?? "", "senha-errada-123"));
    await falhaDe(entrar("fantasma@exemplo.com", "senha-errada-123"));
    await filaDeTarefas.esvaziar(5000);

    const atividades = JSON.stringify(await prisma().atividade.findMany());
    const log = logDeSeguranca.join("");
    for (const texto of [atividades, log]) {
      expect(texto).not.toContain(usuario.email ?? "x@");
      expect(texto).not.toContain("fantasma@");
      expect(texto).not.toContain("senha-errada-123");
    }
  });
});

describe("sessões do login (CA4.6, CA4.10, CA7.5)", () => {
  it("dois logins ao mesmo tempo criam duas sessões independentes", async () => {
    const usuario = await pessoa();

    const [a, b] = await Promise.all([entrar(usuario.email ?? "", SENHA), entrar(usuario.email ?? "", SENHA)]);

    expect(a.token).not.toBe(b.token);
    expect(a.sessao.id).not.toBe(b.sessao.id);
    expect(await prisma().sessao.count({ where: { usuarioId: usuario.id } })).toBe(2);
  });

  it("nasce um token novo e a sessão do cookie antigo é apagada", async () => {
    const usuario = await pessoa();
    const antiga = await prisma().$transaction((tx) =>
      criarSessao(tx, {
        usuarioId: usuario.id,
        lembrar: false,
        userAgent: undefined,
        ip: undefined,
        agora: new Date(agora),
        configuracao: configuracao.sessao,
      }),
    );

    const nova = await entrar(usuario.email ?? "", SENHA, { cookieAntigo: antiga.token });

    expect(nova.token).not.toBe(antiga.token);
    expect(await prisma().sessao.count({ where: { id: antiga.sessao.id } })).toBe(0);
    expect(await prisma().sessao.count({ where: { id: nova.sessao.id } })).toBe(1);
  });

  it("cookie antigo forjado ou fora do formato não atrapalha o login", async () => {
    const usuario = await pessoa();

    const forjado = await entrar(usuario.email ?? "", SENHA, { cookieAntigo: "A".repeat(43) });
    const lixo = await entrar(usuario.email ?? "", SENHA, { cookieAntigo: "'; DROP TABLE sessao;--" });

    expect(forjado.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(lixo.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("CA4.10, na ordem forçada: a desativação ainda NÃO confirmada trava o login, que reavalia a situação e não cria sessão", async () => {
    const usuario = await pessoa();
    // Segura o login DENTRO do hash, depois da reserva da tentativa, até o teste mandar seguir.
    let entrouNoHash!: () => void;
    const noHash = new Promise<void>((resolver) => {
      entrouNoHash = resolver;
    });
    let seguir!: () => void;
    const portao = new Promise<void>((resolver) => {
      seguir = resolver;
    });
    class FilaQueSegura extends FilaDeHash {
      override async executar<T>(tarefa: () => Promise<T>, bilhete?: () => void): Promise<T> {
        entrouNoHash();
        await portao;
        return super.executar(tarefa, bilhete);
      }
    }
    montar({ filaDeHash: new FilaQueSegura({ concorrencia: 1, hashesPorSegundo: 100, relogio }) });
    const login = falhaDe(entrar(usuario.email ?? "", SENHA));
    await noHash;

    // Abre a desativação e a deixa pendurada, com a linha da pessoa travada.
    let travada!: () => void;
    const linhaTravada = new Promise<void>((resolver) => {
      travada = resolver;
    });
    let confirmar!: () => void;
    const aConfirmar = new Promise<void>((resolver) => {
      confirmar = resolver;
    });
    const desativacao = prisma().$transaction(async (tx) => {
      await tx.usuario.update({ where: { id: usuario.id }, data: { situacao: "desativado" } });
      travada();
      await aConfirmar;
      await tx.sessao.deleteMany({ where: { usuarioId: usuario.id } });
    });
    await linhaTravada;

    // O login segue: o hash confere e o UPDATE de sucesso tem de ESPERAR a desativação. Só confirmamos
    // quando o banco mostra alguém esperando uma trava.
    seguir();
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
    await desativacao;
    const erro = await login;

    expect(erro).toBeInstanceOf(ErroContaDesativada);
    expect(await prisma().sessao.count({ where: { usuarioId: usuario.id } })).toBe(0);
    // Reativar não ressuscita nada.
    await prisma().usuario.update({ where: { id: usuario.id }, data: { situacao: "ativo" } });
    expect(await prisma().sessao.count({ where: { usuarioId: usuario.id } })).toBe(0);
  });

  it("login ao mesmo tempo da desativação: nenhuma sessão sobra, nem depois de reativar (20 rodadas, como reforço do teste de ordem forçada)", async () => {
    for (let rodada = 0; rodada < 20; rodada++) {
      const usuario = await pessoa();
      const desativar = prisma().$transaction(async (tx) => {
        await tx.usuario.update({ where: { id: usuario.id }, data: { situacao: "desativado" } });
        await tx.sessao.deleteMany({ where: { usuarioId: usuario.id } });
      });

      await Promise.allSettled([entrar(usuario.email ?? "", SENHA), desativar]);
      await prisma().usuario.update({ where: { id: usuario.id }, data: { situacao: "ativo" } });

      expect(await prisma().sessao.count({ where: { usuarioId: usuario.id } })).toBe(0);
    }
  }, 60_000);
});

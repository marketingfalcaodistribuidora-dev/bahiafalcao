// Limpeza periódica (spec 002, T015; CA5.7; CA1.15; CA5.2; CA7.3; RN25): some só o que venceu, em lotes de
// 5.000, com pausa entre eles e prazo de 60 s. Relógio e pausa são do teste: nada aqui espera de verdade.
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { devolverTentativaDesconhecida, reservarTentativaDesconhecida } from "../../../src/modules/auth/bloqueio.js";
import { contarPedidosNaUltimaHora } from "../../../src/modules/auth/tokens.js";
import { criarLimpeza } from "../../../src/modules/limpeza/limpeza.js";
import type { CamposDeSeguranca } from "../../../src/modules/seguranca/seguranca.js";
import { listarPagina } from "../../../src/modules/usuarios/usuarios.repositorio.js";
import { criarBanco, type Banco } from "../../../src/shared/banco.js";
import { criarBancoDoArquivo, type BancoDoArquivo } from "../../apoio/banco.js";
import { AGORA_DE_TESTE, criarUsuarioNoBanco } from "../../apoio/fabricas.js";

const SEGUNDO = 1000;
const MINUTO = 60 * SEGUNDO;
const HORA = 60 * MINUTO;
const regras = { tentativas: 5, janelaMin: 15, pausaMin: 15 };
const antes = (ms: number) => new Date(AGORA_DE_TESTE.getTime() - ms);
const depois = (ms: number) => new Date(AGORA_DE_TESTE.getTime() + ms);

let doArquivo: BancoDoArquivo;
let banco: Banco;
/** Semeia em massa, sem o corte de 5 s do pool da aplicação (o corte vale para a limpeza, não para o preparo). */
let semeador: pg.Client;
let usuarioId: string;
let duracoesDosDeletes: number[] = [];
const prisma = () => banco.administracao;

interface EventoDeConsulta {
  query: string;
  duration: number;
}

beforeAll(async () => {
  doArquivo = await criarBancoDoArquivo();
  banco = criarBanco({
    url: doArquivo.url,
    conexoes: { publico: 1, administracao: 5 },
    registrarConsultas: true,
  });
  const comEventos = banco.administracao as unknown as {
    $on(evento: "query", ouvinte: (dados: EventoDeConsulta) => void): void;
  };
  comEventos.$on("query", ({ query, duration }) => {
    if (query.includes("DELETE FROM")) duracoesDosDeletes.push(duration);
  });
  usuarioId = (await criarUsuarioNoBanco(prisma())).id;
  semeador = new pg.Client({ connectionString: doArquivo.url });
  await semeador.connect();
});
afterAll(async () => {
  await semeador.end();
  await banco.fechar();
  await doArquivo.apagar();
});
beforeEach(async () => {
  await prisma().$executeRaw`TRUNCATE token, sessao, atividade, tentativa_desconhecida`;
  duracoesDosDeletes = [];
});

/**
 * A limpeza com o relógio parado em AGORA_DE_TESTE; cada pausa é anotada, avança o relógio `avanco` e só termina
 * com `aoPausar` (que recebe quantas pausas já houve).
 */
function montar(avanco = 0, aoPausar: (pausas: number) => Promise<void> = () => Promise.resolve()) {
  let agora = AGORA_DE_TESTE.getTime();
  const pausas: number[] = [];
  const eventos: ({ evento: string } & CamposDeSeguranca)[] = [];
  const limpeza = criarLimpeza({
    banco: prisma(),
    relogio: { agora: () => agora },
    janelaDoBloqueioMin: regras.janelaMin,
    seguranca: {
      registrar: (evento, campos) => {
        eventos.push({ evento, ...campos });
      },
    },
    pausar: (ms) => {
      pausas.push(ms);
      agora += avanco;
      return aoPausar(pausas.length);
    },
  });
  return { limpeza, pausas, eventos };
}

const criarTentativa = (chave: string, primeiraFalhaEm: Date, bloqueadoAte: Date | null = null) =>
  prisma().tentativaDesconhecida.create({ data: { chave, falhas: 1, primeiraFalhaEm, bloqueadoAte } });
const criarSessao = (tokenHash: string, expiraEm: Date) =>
  prisma().sessao.create({
    data: {
      usuarioId,
      tokenHash,
      criadaEm: antes(48 * HORA),
      ultimoUso: antes(48 * HORA),
      expiraEm,
      limiteEm: expiraEm,
    },
  });
const criarToken = (hash: string, criadoEm: Date, expiraEm: Date) =>
  prisma().token.create({ data: { usuarioId, tipo: "redefinir_senha", hash, criadoEm, expiraEm } });
const criarAtividade = (acao: string, criadoEm: Date) =>
  prisma().atividade.create({ data: { usuarioId, acao, ip: "203.0.113.7", criadoEm } });

/** `quantas` tentativas de e-mail desconhecido que já venceram (a janela é de 15 minutos). */
const semearTentativasVencidas = (quantas: number) =>
  semeador.query(
    `INSERT INTO tentativa_desconhecida (chave, falhas, primeira_falha_em)
     SELECT 'vencida-' || n, 1, $1::timestamptz FROM generate_series(1, $2::int) n`,
    [antes(HORA), quantas],
  );
const semearTentativasRecentes = (quantas: number) =>
  semeador.query(
    `INSERT INTO tentativa_desconhecida (chave, falhas, primeira_falha_em)
     SELECT 'recente-' || n, 1, $1::timestamptz FROM generate_series(1, $2::int) n`,
    [AGORA_DE_TESTE, quantas],
  );

describe("some só o que venceu (CA5.7)", () => {
  it("tentativa desconhecida: sai a que passou da janela e da pausa; ficam a bloqueada e a recente", async () => {
    await criarTentativa("vencida", antes(15 * MINUTO));
    await criarTentativa("pausa-terminou", antes(20 * MINUTO), AGORA_DE_TESTE);
    await criarTentativa("ainda-bloqueada", antes(20 * MINUTO), depois(1));
    await criarTentativa("recente", antes(15 * MINUTO - 1));

    await montar().limpeza.limpar();

    const chaves = (await prisma().tentativaDesconhecida.findMany()).map((linha) => linha.chave).sort();
    expect(chaves).toEqual(["ainda-bloqueada", "recente"]);
  });

  it("sessão: sai a vencida, fica a que ainda vale", async () => {
    await criarSessao("vencida", AGORA_DE_TESTE);
    await criarSessao("viva", depois(1));

    await montar().limpeza.limpar();

    expect((await prisma().sessao.findMany()).map((linha) => linha.tokenHash)).toEqual(["viva"]);
  });

  it("link: sai o vencido, fica o que ainda vale", async () => {
    await criarToken("vencido", antes(2 * HORA), AGORA_DE_TESTE);
    await criarToken("valido", antes(2 * HORA), depois(1));

    await montar().limpeza.limpar();

    expect((await prisma().token.findMany()).map((linha) => linha.hash)).toEqual(["valido"]);
  });

  it("atividade: sai a de mais de 12 meses, fica a de exatos 12 meses (RN25, D22)", async () => {
    await criarAtividade("mais_de_12_meses", new Date("2025-11-24T11:59:59.999Z"));
    await criarAtividade("exatos_12_meses", new Date("2025-11-24T12:00:00.000Z"));

    await montar().limpeza.limpar();

    expect((await prisma().atividade.findMany()).map((linha) => linha.acao)).toEqual(["exatos_12_meses"]);
  });

  it("link vencido criado há menos de uma hora fica: ainda conta no limite de pedidos (CA5.2)", async () => {
    await criarToken("curto", antes(30 * MINUTO), antes(25 * MINUTO));

    await montar().limpeza.limpar();

    expect(
      await contarPedidosNaUltimaHora(prisma(), { usuarioId, tipo: "redefinir_senha", agora: AGORA_DE_TESTE }),
    ).toBe(1);
  });

  it("link invalidado fica até vencer (plano §1: invalidar marca, não apaga)", async () => {
    await criarToken("invalidado", antes(2 * HORA), depois(HORA));
    await prisma().token.updateMany({ data: { invalidadoEm: antes(HORA) } });

    await montar().limpeza.limpar();

    expect(await prisma().token.count()).toBe(1);
  });

  it("'convite expirado' continua certo depois de a limpeza apagar o convite vencido (CA1.15)", async () => {
    const pessoa = await criarUsuarioNoBanco(prisma(), { situacao: "convidado" });
    await prisma().token.create({
      data: {
        usuarioId: pessoa.id,
        tipo: "convite",
        hash: "convite-vencido",
        criadoEm: antes(8 * 24 * HORA),
        expiraEm: antes(24 * HORA),
      },
    });

    await montar().limpeza.limpar();

    const { itens } = await listarPagina(prisma(), {
      agora: AGORA_DE_TESTE,
      limite: 25,
      deslocamento: 0,
      situacao: "convite_expirado",
    });
    expect(await prisma().token.count({ where: { usuarioId: pessoa.id } })).toBe(0);
    expect(itens.map((item) => item.id)).toEqual([pessoa.id]);
  });

  it("a linha vencida que outra transação está renovando não é apagada, e a limpeza não espera por ela", async () => {
    await criarTentativa("em-uso", antes(HORA));
    await criarTentativa("vencida", antes(HORA));

    await prisma().$transaction(async (tx) => {
      await reservarTentativaDesconhecida(tx, { chave: "em-uso", agora: AGORA_DE_TESTE, regras });
      await montar().limpeza.limpar();
    });

    expect((await prisma().tentativaDesconhecida.findMany()).map((linha) => linha.chave)).toEqual(["em-uso"]);
  });

  it("a linha renovada por uma transação que termina enquanto a limpeza roda fica, com a contagem nova", async () => {
    await criarTentativa("renovada", antes(HORA));
    let terminou = false;
    let limpando!: Promise<void>;

    await prisma().$transaction(async (tx) => {
      await reservarTentativaDesconhecida(tx, { chave: "renovada", agora: AGORA_DE_TESTE, regras });
      limpando = montar()
        .limpeza.limpar()
        .then(() => {
          terminou = true;
        });
      // Só confirma a renovação com a limpeza já decidida: terminada, ou parada na trava desta transação.
      await vi.waitFor(async () => {
        const { rows } = await semeador.query("SELECT 1 FROM pg_locks WHERE NOT granted");
        expect(terminou || rows.length > 0).toBe(true);
      });
    });
    await limpando;

    const [linha] = await prisma().tentativaDesconhecida.findMany();
    expect(linha).toMatchObject({ chave: "renovada", primeiraFalhaEm: AGORA_DE_TESTE });
  });
});

describe("em lotes (CA5.7)", () => {
  it("100 mil vencidas em cada tabela somem em lotes de 5.000, cada um em menos de 1 s; o válido fica", async () => {
    await semearTentativasVencidas(100_000);
    await semeador.query(
      `INSERT INTO sessao (usuario_id, token_hash, criada_em, ultimo_uso, expira_em, limite_em)
       SELECT $1::uuid, 'vencida-' || n, $2::timestamptz, $2::timestamptz, $3::timestamptz, $3::timestamptz
       FROM generate_series(1, 100000) n`,
      [usuarioId, antes(HORA), antes(MINUTO)],
    );
    await semeador.query(
      `INSERT INTO token (usuario_id, tipo, hash, criado_em, expira_em)
       SELECT $1::uuid, 'redefinir_senha', 'vencido-' || n, $2::timestamptz, $3::timestamptz
       FROM generate_series(1, 100000) n`,
      [usuarioId, antes(2 * HORA), antes(HORA)],
    );
    await semeador.query(
      `INSERT INTO atividade (usuario_id, acao, ip, criado_em)
       SELECT $1::uuid, 'login', '203.0.113.7', $2::timestamptz FROM generate_series(1, 100000) n`,
      [usuarioId, new Date("2025-11-01T00:00:00Z")],
    );
    await criarTentativa("recente", AGORA_DE_TESTE);
    await criarSessao("viva", depois(HORA));
    await criarToken("valido", antes(2 * HORA), depois(HORA));
    await criarAtividade("recente", antes(HORA));
    const { limpeza, pausas } = montar();

    const resultado = await limpeza.limpar();

    expect(resultado).toEqual({
      tentativas: 100_000,
      sessoes: 100_000,
      tokens: 100_000,
      atividades: 100_000,
      completa: true,
    });
    // Por tabela: 20 lotes cheios e um vazio, que encerra; 20 pausas, uma entre cada dois lotes.
    expect(duracoesDosDeletes).toHaveLength(84);
    expect(pausas).toHaveLength(80);
    expect(Math.max(...duracoesDosDeletes)).toBeLessThan(1000);
    expect((await prisma().tentativaDesconhecida.findMany()).map((linha) => linha.chave)).toEqual(["recente"]);
    expect((await prisma().sessao.findMany()).map((linha) => linha.tokenHash)).toEqual(["viva"]);
    expect((await prisma().token.findMany()).map((linha) => linha.hash)).toEqual(["valido"]);
    expect((await prisma().atividade.findMany()).map((linha) => linha.acao)).toEqual(["recente"]);
  }, 180_000);

  it("para no lote que apaga menos de 5.000, com uma pausa curta só entre os lotes", async () => {
    await semearTentativasVencidas(5_001);
    const { limpeza, pausas } = montar();

    const resultado = await limpeza.limpar();

    expect(resultado).toMatchObject({ tentativas: 5_001, completa: true });
    // 2 lotes de tentativas e 1 de cada uma das outras três tabelas.
    expect(duracoesDosDeletes).toHaveLength(5);
    expect(pausas).toEqual([100]);
  });

  it("o prazo de 60 s encerra a limpeza no meio; o que sobrou fica para a próxima", async () => {
    await semearTentativasVencidas(20_000);
    await criarSessao("vencida", antes(MINUTO));
    const { limpeza } = montar(30 * SEGUNDO);

    const resultado = await limpeza.limpar();

    expect(resultado).toMatchObject({ tentativas: 10_000, sessoes: 0, completa: false });
    expect(await prisma().tentativaDesconhecida.count()).toBe(10_000);
    expect(await prisma().sessao.count()).toBe(1);
  });
});

const tirarATabela = () => semeador.query("ALTER TABLE tentativa_desconhecida RENAME TO tentativa_fora");
const devolverATabela = () => semeador.query("ALTER TABLE tentativa_fora RENAME TO tentativa_desconhecida");
/** Faz tudo o que a limpeza pede a esta tabela falhar no banco (42P01), enquanto `acao` roda. */
async function semATabelaDeTentativas<T>(acao: () => Promise<T>): Promise<T> {
  await tirarATabela();
  return acao().finally(() => devolverATabela());
}

describe("quando a limpeza falha (D35)", () => {
  it("a falha de uma tabela não impede as outras, e só o evento vai ao log de segurança", async () => {
    await criarTentativa("vencida", antes(HORA));
    await criarSessao("vencida", antes(MINUTO));
    await criarToken("vencido", antes(2 * HORA), antes(MINUTO));
    await criarAtividade("antiga", new Date("2025-11-01T00:00:00Z"));
    const { limpeza, eventos } = montar();

    const resultado = await semATabelaDeTentativas(() => limpeza.limpar());

    expect(resultado).toEqual({ tentativas: 0, sessoes: 1, tokens: 1, atividades: 1, completa: false });
    expect(eventos).toEqual([{ evento: "limpeza_falhou" }]);
    expect(await prisma().tentativaDesconhecida.count()).toBe(1);
  });

  it("o que já tinha saído antes da falha conta no resultado", async () => {
    await semearTentativasVencidas(10_000);
    const { limpeza, eventos } = montar(0, async (pausas) => {
      if (pausas === 1) await tirarATabela();
    });

    const resultado = await limpeza.limpar().finally(() => devolverATabela());

    expect(resultado).toMatchObject({ tentativas: 5_000, completa: false });
    expect(eventos).toEqual([{ evento: "limpeza_falhou" }]);
  });

  it("a conferência do teto que falha não rejeita: registra o evento e diz que não passou", async () => {
    const { limpeza, eventos } = montar();

    const passou = await semATabelaDeTentativas(() => limpeza.conferirTeto());

    expect(passou).toBe(false);
    expect(eventos).toEqual([{ evento: "limpeza_falhou" }]);
  });
});

describe("teto de tentativas desconhecidas (plano §1, CA7.3)", () => {
  it("acima de 200 mil linhas: alerta no log de segurança e apaga já as vencidas; as outras ficam", async () => {
    await semearTentativasVencidas(150_000);
    await semearTentativasRecentes(50_001);
    await prisma().$executeRaw`ANALYZE tentativa_desconhecida`;
    const { limpeza, eventos } = montar();

    const passou = await limpeza.conferirTeto();

    expect(passou).toBe(true);
    expect(eventos).toEqual([{ evento: "tentativas_desconhecidas_acima_do_limite", quantidade: 200_001 }]);
    expect(await prisma().tentativaDesconhecida.count()).toBe(50_001);
  }, 60_000);

  it("com exatas 200 mil linhas não alerta nem apaga", async () => {
    await semearTentativasVencidas(200_000);
    await prisma().$executeRaw`ANALYZE tentativa_desconhecida`;
    const { limpeza, eventos } = montar();

    const passou = await limpeza.conferirTeto();

    expect(passou).toBe(false);
    expect(eventos).toEqual([]);
    expect(await prisma().tentativaDesconhecida.count()).toBe(200_000);
  }, 60_000);

  it("acima do teto e sem nenhuma vencida, a tentativa nova continua criando linha", async () => {
    await semearTentativasRecentes(200_001);
    await prisma().$executeRaw`ANALYZE tentativa_desconhecida`;
    const { limpeza, eventos } = montar();
    await limpeza.conferirTeto();

    const reserva = await reservarTentativaDesconhecida(prisma(), { chave: "nova", agora: AGORA_DE_TESTE, regras });

    expect(eventos).toHaveLength(1);
    expect(reserva).toEqual({ bloqueada: false, numero: 1 });
    expect(await prisma().tentativaDesconhecida.count()).toBe(200_002);
  }, 60_000);

  it("depois de uma rajada de 503 (tentativas devolvidas) o teto ainda dispara, e só conta o que ficou", async () => {
    await semearTentativasRecentes(200_001);
    const chaves = Array.from({ length: 50 }, (_, i) => `rajada-${String(i)}`);
    await Promise.all(
      chaves.map((chave) => reservarTentativaDesconhecida(prisma(), { chave, agora: AGORA_DE_TESTE, regras })),
    );
    await Promise.all(
      chaves.map((chave) => devolverTentativaDesconhecida(prisma(), { chave, tentativas: 5, eraBloqueio: false })),
    );
    await prisma().$executeRaw`ANALYZE tentativa_desconhecida`;
    const { limpeza, eventos } = montar();

    const passou = await limpeza.conferirTeto();

    expect(passou).toBe(true);
    expect(eventos).toEqual([{ evento: "tentativas_desconhecidas_acima_do_limite", quantidade: 200_001 }]);
    expect(await prisma().tentativaDesconhecida.count()).toBe(200_001);
  }, 60_000);
});

// Quando a limpeza roda e quando para (spec 002, T015; CA5.7; D35): uma por vez, de hora em hora, a conferência
// do teto a cada 1.000 tentativas novas, a falha que espera a hora seguinte e a parada do desligamento. O gatilho
// usa o setInterval falso do Vitest (só ele: o pg precisa dos outros temporizadores); nada espera de verdade.
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { criarLimpeza, type Limpeza } from "../../../src/modules/limpeza/limpeza.js";
import type { CamposDeSeguranca } from "../../../src/modules/seguranca/seguranca.js";
import { criarBanco, type Banco } from "../../../src/shared/banco.js";
import { criarBancoDoArquivo, type BancoDoArquivo } from "../../apoio/banco.js";
import { AGORA_DE_TESTE, criarUsuarioNoBanco } from "../../apoio/fabricas.js";

const MINUTO = 60 * 1000;
const HORA = 60 * MINUTO;
const ALERTA = { evento: "tentativas_desconhecidas_acima_do_limite", quantidade: 200_001 };
const FALHA = { evento: "limpeza_falhou" };

let doArquivo: BancoDoArquivo;
let banco: Banco;
/** Semeia em massa, sem o corte de 5 s do pool da aplicação. */
let semeador: pg.Client;
let deletes = 0;
const prisma = () => banco.administracao;

beforeAll(async () => {
  doArquivo = await criarBancoDoArquivo();
  banco = criarBanco({ url: doArquivo.url, conexoes: { publico: 1, administracao: 5 }, registrarConsultas: true });
  const comEventos = banco.administracao as unknown as {
    $on(evento: "query", ouvinte: (dados: { query: string }) => void): void;
  };
  comEventos.$on("query", ({ query }) => {
    if (query.includes("DELETE FROM")) deletes += 1;
  });
  semeador = new pg.Client({ connectionString: doArquivo.url });
  await semeador.connect();
});
afterAll(async () => {
  await semeador.end();
  await banco.fechar();
  await doArquivo.apagar();
});
beforeEach(async () => {
  await semeador.query("TRUNCATE token, sessao, atividade, tentativa_desconhecida");
  deletes = 0;
});

/** A limpeza com o relógio parado; cada pausa entre lotes só termina com `aoPausar`. */
function montar(aoPausar: () => Promise<void> = () => Promise.resolve()) {
  const eventos: ({ evento: string } & CamposDeSeguranca)[] = [];
  const limpeza = criarLimpeza({
    banco: prisma(),
    relogio: { agora: () => AGORA_DE_TESTE.getTime() },
    janelaDoBloqueioMin: 15,
    seguranca: {
      registrar: (evento, campos) => {
        eventos.push({ evento, ...campos });
      },
    },
    pausar: aoPausar,
  });
  return { limpeza, eventos };
}

const semearVencidas = (quantas: number) =>
  semeador.query(
    `INSERT INTO tentativa_desconhecida (chave, falhas, primeira_falha_em)
     SELECT 'vencida-' || n, 1, $1::timestamptz FROM generate_series(1, $2::int) n`,
    [new Date(AGORA_DE_TESTE.getTime() - HORA), quantas],
  );
/** Uma tabela com 200.001 tentativas recentes (uma acima do teto) e a estimativa do catálogo em dia. */
const passarDoTeto = async () => {
  await semeador.query(
    `INSERT INTO tentativa_desconhecida (chave, falhas, primeira_falha_em)
     SELECT 'recente-' || n, 1, $1::timestamptz FROM generate_series(1, 200001) n`,
    [AGORA_DE_TESTE],
  );
  await semeador.query("ANALYZE tentativa_desconhecida");
};
const quantasTentativas = () => prisma().tentativaDesconhecida.count();
const semNenhuma = async () => {
  expect(await quantasTentativas()).toBe(0);
};

/** Faz tudo o que a limpeza pede a esta tabela falhar no banco (42P01), enquanto `acao` roda. */
async function semATabelaDeTentativas<T>(acao: () => Promise<T>): Promise<T> {
  await semeador.query("ALTER TABLE tentativa_desconhecida RENAME TO tentativa_fora");
  return acao().finally(() => semeador.query("ALTER TABLE tentativa_fora RENAME TO tentativa_desconhecida"));
}

/** Conta `vezes` tentativas novas de e-mail desconhecido, como o login faz. */
const contarTentativas = (limpeza: Limpeza, vezes: number) => {
  for (let i = 0; i < vezes; i++) limpeza.contarTentativaNova();
};

describe("uma limpeza por vez", () => {
  it("a segunda só começa quando a primeira acaba", async () => {
    await semearVencidas(10_000);
    let soltar!: () => void;
    const portao = new Promise<void>((resolver) => {
      soltar = resolver;
    });
    let avisar!: () => void;
    const naPausa = new Promise<void>((resolver) => {
      avisar = resolver;
    });
    const { limpeza } = montar(() => {
      avisar();
      return portao;
    });

    const primeira = limpeza.limpar();
    await naPausa;
    const segunda = limpeza.limpar();
    await semeador.query("SELECT 1");
    soltar();

    expect(await primeira).toMatchObject({ tentativas: 10_000, completa: true });
    expect(await segunda).toMatchObject({ tentativas: 0, completa: true });
  });
});

describe("parada (desligamento)", () => {
  it("parar no meio: o lote em andamento termina, nenhum outro começa e só então a parada termina", async () => {
    await semearVencidas(15_000);
    const pessoa = await criarUsuarioNoBanco(prisma());
    const vencidaEm = new Date(AGORA_DE_TESTE.getTime() - MINUTO);
    await prisma().sessao.create({
      data: {
        usuarioId: pessoa.id,
        tokenHash: "vencida",
        criadaEm: vencidaEm,
        ultimoUso: vencidaEm,
        expiraEm: vencidaEm,
        limiteEm: vencidaEm,
      },
    });
    const ordem: string[] = [];
    let parando!: Promise<unknown>;
    const { limpeza } = montar(() => {
      parando = limpeza.parar().then(() => ordem.push("parou"));
      return Promise.resolve();
    });

    const resultado = await limpeza.limpar();
    ordem.push("limpeza");
    await parando;

    expect(resultado).toMatchObject({ tentativas: 5_000, sessoes: 0, completa: false });
    expect(ordem).toEqual(["limpeza", "parou"]);
    expect(await quantasTentativas()).toBe(10_000);
    expect(await prisma().sessao.count()).toBe(1);
  });

  it("depois de parar, nada mais toca o banco", async () => {
    const { limpeza, eventos } = montar();
    await limpeza.parar();

    const [resultado, passou] = await semATabelaDeTentativas(() =>
      Promise.all([limpeza.limpar(), limpeza.conferirTeto()]),
    );

    expect(resultado).toEqual({ tentativas: 0, sessoes: 0, tokens: 0, atividades: 0, completa: false });
    expect(passou).toBe(false);
    expect(eventos).toEqual([]);
    expect(deletes).toBe(0);
  });
});

describe("gatilho de hora em hora", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("limpa a cada hora, e não antes", async () => {
    const { limpeza } = montar();
    await semearVencidas(1);
    limpeza.iniciar();

    vi.advanceTimersByTime(HORA - 1);
    expect(await quantasTentativas()).toBe(1);
    vi.advanceTimersByTime(1);
    await vi.waitFor(semNenhuma);

    await semearVencidas(1);
    vi.advanceTimersByTime(HORA);
    await vi.waitFor(semNenhuma);
    await limpeza.parar();
  });

  it("não segura o processo aberto (unref)", async () => {
    const { limpeza } = montar();
    const criarIntervalo = vi.spyOn(globalThis, "setInterval");

    limpeza.iniciar();

    const temporizador = criarIntervalo.mock.results[0]?.value as NodeJS.Timeout | undefined;
    expect(temporizador?.hasRef()).toBe(false);
    criarIntervalo.mockRestore();
    await limpeza.parar();
  });

  it("parar desliga o gatilho", async () => {
    const { limpeza } = montar();
    limpeza.iniciar();
    const ligados = vi.getTimerCount();

    await limpeza.parar();

    expect(ligados).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a limpeza que falhou não é tentada de novo antes da hora seguinte (D35)", async () => {
    const { limpeza, eventos } = montar();
    await semearVencidas(1);
    limpeza.iniciar();
    await semATabelaDeTentativas(async () => {
      vi.advanceTimersByTime(HORA);
      await vi.waitFor(() => {
        expect(eventos).toEqual([FALHA]);
      });
    });

    // A espera acima anda o relógio do gatilho em menos de um minuto.
    vi.advanceTimersByTime(HORA - MINUTO);
    const antesDaHora = await quantasTentativas();
    vi.advanceTimersByTime(MINUTO);
    await vi.waitFor(semNenhuma);

    expect(antesDaHora).toBe(1);
    expect(eventos).toEqual([FALHA]);
    await limpeza.parar();
  });

  it("nem um log de segurança com defeito vira rejeição sem dono (D35: a API nunca cai por isso)", async () => {
    const rejeicoes: unknown[] = [];
    const anotar = (erro: unknown) => rejeicoes.push(erro);
    process.on("unhandledRejection", anotar);
    const registrar = vi.fn(() => {
      throw new Error("log com defeito");
    });
    const limpeza = criarLimpeza({
      banco: prisma(),
      relogio: { agora: () => AGORA_DE_TESTE.getTime() },
      janelaDoBloqueioMin: 15,
      seguranca: { registrar },
      pausar: () => Promise.resolve(),
    });
    limpeza.iniciar();

    await semATabelaDeTentativas(async () => {
      vi.advanceTimersByTime(HORA);
      contarTentativas(limpeza, 1000);
      await vi.waitFor(() => {
        expect(registrar).toHaveBeenCalledTimes(2);
      });
    });
    await limpeza.parar();
    process.off("unhandledRejection", anotar);

    expect(rejeicoes).toEqual([]);
  });
});

describe("conferência do teto a cada 1.000 tentativas novas", () => {
  it("na milésima confere, e de novo só depois de mais 1.000", async () => {
    await passarDoTeto();
    const { limpeza, eventos } = montar();

    // `limpar` espera a vez: quando termina, a conferência que houver já terminou.
    contarTentativas(limpeza, 999);
    await limpeza.limpar();
    const na999 = [...eventos];
    contarTentativas(limpeza, 1);
    await limpeza.limpar();
    const na1000 = [...eventos];
    contarTentativas(limpeza, 999);
    await limpeza.limpar();
    const na1999 = [...eventos];
    contarTentativas(limpeza, 1);
    await limpeza.limpar();

    expect(na999).toEqual([]);
    expect(na1000).toEqual([ALERTA]);
    expect(na1999).toEqual([ALERTA]);
    expect(eventos).toEqual([ALERTA, ALERTA]);
  }, 60_000);

  it("a conferência que falhou só se repete depois de mais 1.000 (D35)", async () => {
    await passarDoTeto();
    const { limpeza, eventos } = montar();

    await semATabelaDeTentativas(async () => {
      contarTentativas(limpeza, 1000);
      await vi.waitFor(() => {
        expect(eventos).toEqual([FALHA]);
      });
    });
    contarTentativas(limpeza, 999);
    await limpeza.limpar();
    const na1999 = [...eventos];
    contarTentativas(limpeza, 1);
    await limpeza.limpar();

    expect(na1999).toEqual([FALHA]);
    expect(eventos).toEqual([FALHA, ALERTA]);
  }, 60_000);

  it("contar depois de parar não confere nada", async () => {
    await passarDoTeto();
    const { limpeza, eventos } = montar();
    await limpeza.parar();

    contarTentativas(limpeza, 1000);
    await limpeza.limpar();

    expect(eventos).toEqual([]);
  }, 60_000);
});

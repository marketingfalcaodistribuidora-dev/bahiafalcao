// Fila de hash (spec 002, T003; RN28; CA5.8): o trabalho caro de calcular hash tem teto. Uma
// permissão por hash (liberada mesmo se a tarefa falhar), fila curta e com prazo, e um teto global
// por segundo. Passou disso, a recusa é imediata (503 com Retry-After) e a tarefa nem roda.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { concorrenciaDeHash, FilaDeHash } from "../../../../src/modules/auth/fila-de-hash.js";
import { ErroIndisponivel } from "../../../../src/shared/erros.js";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

/** Relógio que só anda quando o teste manda (usado pelo teto por segundo). */
function relogioFixo(inicio = 1_000_000) {
  let agora = inicio;
  return { agora: () => agora, avancar: (ms: number) => (agora += ms) };
}

/** Uma tarefa que só termina quando o teste manda, e que avisa quando começou a rodar. */
function tarefaControlada<T = string>(resultado: T) {
  let concluir: () => void = () => undefined;
  let falhar: (erro: Error) => void = () => undefined;
  const estado = { comecou: false };
  const tarefa = vi.fn(
    () =>
      new Promise<T>((resolver, rejeitar) => {
        estado.comecou = true;
        concluir = () => {
          resolver(resultado);
        };
        falhar = rejeitar;
      }),
  );
  return {
    tarefa,
    estado,
    concluir: () => {
      concluir();
    },
    falhar: (erro: Error) => {
      falhar(erro);
    },
  };
}

const deixarAndar = () => vi.advanceTimersByTimeAsync(0);

const opcoes = (ajustes: Partial<ConstructorParameters<typeof FilaDeHash>[0]> = {}) => ({
  concorrencia: 2,
  hashesPorSegundo: 1000,
  relogio: relogioFixo(),
  ...ajustes,
});

/** O erro com que a promessa foi rejeitada. */
async function recusadaPor(promessa: Promise<unknown>): Promise<unknown> {
  try {
    await promessa;
  } catch (erro) {
    return erro;
  }
  throw new Error("a tarefa deveria ter sido recusada");
}

describe("FilaDeHash: permissões", () => {
  it("roda até a concorrência ao mesmo tempo, e o resto espera a sua vez", async () => {
    const fila = new FilaDeHash(opcoes({ concorrencia: 2 }));
    const [a, b, c] = [tarefaControlada("a"), tarefaControlada("b"), tarefaControlada("c")];

    const resultados = [fila.executar(a.tarefa), fila.executar(b.tarefa), fila.executar(c.tarefa)];
    await deixarAndar();
    const comecaramDeInicio = [a.estado.comecou, b.estado.comecou, c.estado.comecou];
    a.concluir();
    await deixarAndar();
    const comecouDepois = c.estado.comecou;
    b.concluir();
    c.concluir();

    expect(comecaramDeInicio).toEqual([true, true, false]);
    expect(comecouDepois).toBe(true);
    expect(await Promise.all(resultados)).toEqual(["a", "b", "c"]);
  });

  it("libera a permissão mesmo quando a tarefa falha", async () => {
    const fila = new FilaDeHash(opcoes({ concorrencia: 1 }));
    const quebra = tarefaControlada("quebra");
    const seguinte = tarefaControlada("depois");

    const falha = recusadaPor(fila.executar(quebra.tarefa));
    const depois = fila.executar(seguinte.tarefa);
    await deixarAndar();
    quebra.falhar(new Error("a tarefa falhou"));
    await deixarAndar();
    seguinte.concluir();

    expect(await falha).toEqual(new Error("a tarefa falhou"));
    expect(await depois).toBe("depois");
  });

  it("pega, solta e pega de novo: tarefas em sequência não travam com concorrência 1", async () => {
    const fila = new FilaDeHash(opcoes({ concorrencia: 1 }));

    const primeira = await fila.executar(() => Promise.resolve("verificar a senha atual"));
    const segunda = await fila.executar(() => Promise.resolve("gerar a senha nova"));

    expect([primeira, segunda]).toEqual(["verificar a senha atual", "gerar a senha nova"]);
  });
});

describe("FilaDeHash: fila curta e com prazo (CA5.8)", () => {
  it("recusa na hora quando a fila está cheia, sem rodar a tarefa, e manda esperar", async () => {
    const fila = new FilaDeHash(opcoes({ concorrencia: 1, maximoNaFila: 2 }));
    const rodando = tarefaControlada("rodando");
    const esperando = [tarefaControlada("e1"), tarefaControlada("e2")];
    const demais = tarefaControlada("demais");

    const resultados = [fila.executar(rodando.tarefa), ...esperando.map((t) => fila.executar(t.tarefa))];
    await deixarAndar();
    const erro = await recusadaPor(fila.executar(demais.tarefa));
    rodando.concluir();
    await deixarAndar();
    esperando[0]?.concluir();
    await deixarAndar();
    esperando[1]?.concluir();
    await Promise.all(resultados);

    expect(erro).toBeInstanceOf(ErroIndisponivel);
    expect((erro as ErroIndisponivel).retryAfterSegundos).toBeGreaterThanOrEqual(1);
    expect(demais.tarefa).not.toHaveBeenCalled();
  });

  it("recusa quem espera além do prazo, sem rodar a tarefa, e tira da fila", async () => {
    const fila = new FilaDeHash(opcoes({ concorrencia: 1, esperaMaximaMs: 2_000 }));
    const rodando = tarefaControlada("rodando");
    const esperou = tarefaControlada("esperou");

    const resultado = fila.executar(rodando.tarefa);
    const recusada = recusadaPor(fila.executar(esperou.tarefa));
    await vi.advanceTimersByTimeAsync(1_999);
    const antesDoPrazo = esperou.tarefa.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1);
    const erro = await recusada;
    rodando.concluir();
    await resultado;
    await deixarAndar();

    expect(antesDoPrazo).toBe(0);
    expect(erro).toBeInstanceOf(ErroIndisponivel);
    expect(esperou.tarefa).not.toHaveBeenCalled();
  });

  it("não recusa quem consegue a permissão antes do prazo", async () => {
    const fila = new FilaDeHash(opcoes({ concorrencia: 1, esperaMaximaMs: 2_000 }));
    const primeira = tarefaControlada("primeira");
    const segunda = tarefaControlada("segunda");

    const a = fila.executar(primeira.tarefa);
    const b = fila.executar(segunda.tarefa);
    await vi.advanceTimersByTimeAsync(1_500);
    primeira.concluir();
    await vi.advanceTimersByTimeAsync(0);
    segunda.concluir();

    expect(await a).toBe("primeira");
    expect(await b).toBe("segunda");
  });
});

describe("FilaDeHash: teto global por segundo", () => {
  it("aceita a rajada do teto e recusa a seguinte, sem rodar a tarefa", async () => {
    const fila = new FilaDeHash(opcoes({ concorrencia: 50, hashesPorSegundo: 8 }));

    for (let i = 0; i < 8; i++) await fila.executar(() => Promise.resolve(i));
    const demais = vi.fn(() => Promise.resolve("demais"));
    const erro = await recusadaPor(fila.executar(demais));

    expect(erro).toBeInstanceOf(ErroIndisponivel);
    expect((erro as ErroIndisponivel).retryAfterSegundos).toBeGreaterThanOrEqual(1);
    expect(demais).not.toHaveBeenCalled();
  });

  it("repõe as vagas com o passar do tempo, na taxa do teto", async () => {
    const relogio = relogioFixo();
    const fila = new FilaDeHash(opcoes({ concorrencia: 50, hashesPorSegundo: 8, relogio }));
    for (let i = 0; i < 8; i++) await fila.executar(() => Promise.resolve(i));

    relogio.avancar(125);
    const uma = await fila.executar(() => Promise.resolve("uma por 125 ms"));
    const outra = await recusadaPor(fila.executar(() => Promise.resolve("outra")));
    relogio.avancar(1_000);
    const denovo = await fila.executar(() => Promise.resolve("depois de 1 s"));

    expect(uma).toBe("uma por 125 ms");
    expect(outra).toBeInstanceOf(ErroIndisponivel);
    expect(denovo).toBe("depois de 1 s");
  });

  it("um relógio que anda para trás (ajuste de NTP) não consome as fichas que restam", async () => {
    const relogio = relogioFixo();
    const fila = new FilaDeHash(opcoes({ concorrencia: 50, hashesPorSegundo: 8, relogio }));
    for (let i = 0; i < 4; i++) await fila.executar(() => Promise.resolve(i));

    relogio.avancar(-10_000);
    const resultados = [];
    for (let i = 0; i < 4; i++) resultados.push(await fila.executar(() => Promise.resolve("ainda cabe")));

    expect(resultados).toEqual(["ainda cabe", "ainda cabe", "ainda cabe", "ainda cabe"]);
  });

  it("a recusa pelo teto não deixa permissão nem vaga presa: passado o tempo, a próxima roda na hora", async () => {
    const relogio = relogioFixo();
    const fila = new FilaDeHash(opcoes({ concorrencia: 1, hashesPorSegundo: 8, relogio }));
    for (let i = 0; i < 8; i++) await fila.executar(() => Promise.resolve(i));
    await recusadaPor(fila.executar(() => Promise.resolve("recusada")));

    relogio.avancar(1_000);
    const tarefa = tarefaControlada("livre");
    const resultado = fila.executar(tarefa.tarefa);
    await deixarAndar();
    const comecouNaHora = tarefa.estado.comecou;
    tarefa.concluir();

    expect(comecouNaHora).toBe(true);
    expect(await resultado).toBe("livre");
  });
});

describe("concorrenciaDeHash", () => {
  it.each([
    [1, 1],
    [2, 1],
    [3, 2],
    [28, 2],
  ])("com %s CPU(s), roda %s hash(es) ao mesmo tempo", (cpus, esperado) => {
    expect(concorrenciaDeHash(cpus)).toBe(esperado);
  });
});

describe("FilaDeHash.haVaga: a checagem prévia, sem gastar ficha nem permissão (review B)", () => {
  it("com permissão livre e fichas, há vaga, e perguntar não consome nada", () => {
    const fila = new FilaDeHash(opcoes({ concorrencia: 1, hashesPorSegundo: 8 }));

    for (let i = 0; i < 20; i++) expect(fila.haVaga()).toBe(true);
  });

  it("sem fichas (teto por segundo esgotado), não há vaga", async () => {
    const fila = new FilaDeHash(opcoes({ concorrencia: 50, hashesPorSegundo: 8 }));
    for (let i = 0; i < 8; i++) await fila.executar(() => Promise.resolve(i));

    expect(fila.haVaga()).toBe(false);
  });

  it("com a permissão ocupada e a fila de espera cheia, não há vaga", async () => {
    const fila = new FilaDeHash(opcoes({ concorrencia: 1, hashesPorSegundo: 100, maximoNaFila: 1 }));
    const a = tarefaControlada("a");
    const b = tarefaControlada("b");
    const primeira = fila.executar(a.tarefa);
    const segunda = fila.executar(b.tarefa);
    await deixarAndar();

    expect(fila.haVaga()).toBe(false);
    a.concluir();
    await deixarAndar();
    b.concluir();
    await Promise.all([primeira, segunda]);
  });

  it("com a permissão ocupada mas ainda cabendo gente na fila, há vaga", async () => {
    const fila = new FilaDeHash(opcoes({ concorrencia: 1, hashesPorSegundo: 100, maximoNaFila: 2 }));
    const a = tarefaControlada("a");
    const primeira = fila.executar(a.tarefa);
    await deixarAndar();

    expect(fila.haVaga()).toBe(true);
    a.concluir();
    await primeira;
  });

  it("volta a ter vaga quando as fichas se repõem", async () => {
    const relogio = relogioFixo();
    const fila = new FilaDeHash(opcoes({ concorrencia: 50, hashesPorSegundo: 8, relogio }));
    for (let i = 0; i < 8; i++) await fila.executar(() => Promise.resolve(i));
    relogio.avancar(1000);

    expect(fila.haVaga()).toBe(true);
  });
});

describe("FilaDeHash.reservarVaga: o bilhete síncrono (review B, performance A1)", () => {
  it("reserva até a capacidade (permissões + fila) e recusa a seguinte", () => {
    const fila = new FilaDeHash(opcoes({ concorrencia: 1, hashesPorSegundo: 100, maximoNaFila: 2 }));

    const bilhetes = Array.from({ length: 4 }, () => fila.reservarVaga());

    expect(bilhetes.filter((b) => b !== null)).toHaveLength(3);
    expect(bilhetes[3]).toBeNull();
  });

  it("reserva até o teto de fichas por segundo, e a seguinte é recusada", () => {
    const fila = new FilaDeHash(opcoes({ concorrencia: 50, hashesPorSegundo: 3 }));

    const bilhetes = Array.from({ length: 5 }, () => fila.reservarVaga());

    expect(bilhetes.filter((b) => b !== null)).toHaveLength(3);
  });

  it("uma reserva em aberto tira a vaga de haVaga() e de quem pede depois", () => {
    const fila = new FilaDeHash(opcoes({ concorrencia: 1, hashesPorSegundo: 100, maximoNaFila: 0 }));

    const bilhete = fila.reservarVaga();

    expect(bilhete).not.toBeNull();
    expect(fila.haVaga()).toBe(false);
    expect(fila.reservarVaga()).toBeNull();
  });

  it("liberar o bilhete devolve a vaga, e liberar de novo não devolve duas vezes", () => {
    const fila = new FilaDeHash(opcoes({ concorrencia: 1, hashesPorSegundo: 100, maximoNaFila: 0 }));
    const bilhete = fila.reservarVaga();

    bilhete?.();
    bilhete?.();

    expect(fila.reservarVaga()).not.toBeNull();
    expect(fila.reservarVaga()).toBeNull();
  });

  it("executar com o bilhete o consome: roda a tarefa e a vaga volta quando ela termina", async () => {
    const fila = new FilaDeHash(opcoes({ concorrencia: 1, hashesPorSegundo: 100, maximoNaFila: 0 }));
    const bilhete = fila.reservarVaga();
    const a = tarefaControlada("a");

    const rodando = fila.executar(a.tarefa, bilhete ?? undefined);
    await deixarAndar();

    expect(a.estado.comecou).toBe(true);
    a.concluir();
    expect(await rodando).toBe("a");
    expect(fila.reservarVaga()).not.toBeNull();
  });

  it("quem tem bilhete nunca toma 503 por causa das reservas dos outros", async () => {
    const fila = new FilaDeHash(opcoes({ concorrencia: 1, hashesPorSegundo: 100, maximoNaFila: 1 }));
    const bilheteA = fila.reservarVaga();
    const bilheteB = fila.reservarVaga();
    const a = tarefaControlada("a");
    const b = tarefaControlada("b");

    const primeira = fila.executar(a.tarefa, bilheteA ?? undefined);
    const segunda = fila.executar(b.tarefa, bilheteB ?? undefined);
    await deixarAndar();
    a.concluir();
    await deixarAndar();
    b.concluir();

    expect(await Promise.all([primeira, segunda])).toEqual(["a", "b"]);
  });
});

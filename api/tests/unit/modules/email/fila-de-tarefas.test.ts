// Fila de tarefas em memória (spec 002, T005; RN19; CA5.3, CA6.1, CA6.3): os e-mails e os avisos
// saem FORA da requisição, por uma fila com duas faixas (avisos de segurança e "esqueci a senha"),
// concorrência limitada, tamanho máximo por faixa, descarte amostrado no log e desligamento que
// espera até um prazo. As tarefas só terminam quando o teste manda; o único relógio real é o prazo
// curto do `esvaziar` que estoura (20 ms), cujo resultado não depende da velocidade da máquina.
import { describe, expect, it, vi } from "vitest";
import { FilaDeTarefas } from "../../../../src/modules/email/fila-de-tarefas.js";

/** Uma tarefa que só termina quando o teste chama `terminar()` (ou `falhar()`). */
function tarefaControlada() {
  let terminar!: () => void;
  let falhar!: (erro: Error) => void;
  const iniciou = vi.fn();
  const tarefa = () =>
    new Promise<void>((resolver, rejeitar) => {
      iniciou();
      terminar = resolver;
      falhar = rejeitar;
    });
  return {
    tarefa,
    iniciou,
    terminar: () => {
      terminar();
    },
    falhar: (erro: Error) => {
      falhar(erro);
    },
  };
}

const aoLonge = () => 0;

function criarFila(opcoes: Partial<ConstructorParameters<typeof FilaDeTarefas>[0]> = {}) {
  return new FilaDeTarefas({
    concorrencia: 1,
    maximoPorFaixa: { avisos: 3, esqueci: 3 },
    relogio: aoLonge,
    ...opcoes,
  });
}

/** Uma tarefa que só anota o nome na lista, para conferir a ordem. */
const registrar = (ordem: string[], nome: string) => () => {
  ordem.push(nome);
  return Promise.resolve();
};

/** Deixa as promessas pendentes andarem. */
const soltar = () => new Promise<void>((resolver) => setImmediate(resolver));

describe("FilaDeTarefas", () => {
  it("roda a tarefa depois de devolver o controle a quem agendou", async () => {
    const fila = criarFila();
    const a = tarefaControlada();

    const aceita = fila.agendar("avisos", a.tarefa);

    expect(aceita).toBe(true);
    expect(a.iniciou).not.toHaveBeenCalled();
    await soltar();
    expect(a.iniciou).toHaveBeenCalledOnce();
    a.terminar();
    expect(await fila.esvaziar(1000)).toBe(true);
  });

  it("respeita a concorrência: a segunda espera a primeira terminar", async () => {
    const fila = criarFila({ concorrencia: 1 });
    const a = tarefaControlada();
    const b = tarefaControlada();
    fila.agendar("avisos", a.tarefa);
    fila.agendar("avisos", b.tarefa);

    await soltar();
    expect(b.iniciou).not.toHaveBeenCalled();
    a.terminar();
    await soltar();

    expect(b.iniciou).toHaveBeenCalledOnce();
    b.terminar();
    expect(await fila.esvaziar(1000)).toBe(true);
  });

  it("descarta quando a faixa está cheia e avisa quem agendou com false", async () => {
    const fila = criarFila({ maximoPorFaixa: { avisos: 2, esqueci: 2 } });
    const rodando = tarefaControlada();
    fila.agendar("esqueci", rodando.tarefa);
    await soltar();
    const resultados = [
      fila.agendar("esqueci", () => Promise.resolve()),
      fila.agendar("esqueci", () => Promise.resolve()),
      fila.agendar("esqueci", () => Promise.resolve()),
    ];

    expect(resultados).toEqual([true, true, false]);
    rodando.terminar();
    await fila.esvaziar(1000);
  });

  it("uma faixa cheia não tira a vez da outra (o aviso de segurança passa mesmo sob enxurrada de 'esqueci')", async () => {
    const fila = criarFila({ maximoPorFaixa: { avisos: 2, esqueci: 1 } });
    const rodando = tarefaControlada();
    fila.agendar("esqueci", rodando.tarefa);
    await soltar();
    fila.agendar("esqueci", () => Promise.resolve());

    const esqueciCheia = fila.agendar("esqueci", () => Promise.resolve());
    const aviso = fila.agendar("avisos", () => Promise.resolve());

    expect(esqueciCheia).toBe(false);
    expect(aviso).toBe(true);
    rodando.terminar();
    await fila.esvaziar(1000);
  });

  it("alterna entre as faixas: uma fila longa de 'esqueci' não segura o aviso para o fim", async () => {
    const fila = criarFila({ concorrencia: 1 });
    const ordem: string[] = [];
    const primeiro = tarefaControlada();
    fila.agendar("esqueci", primeiro.tarefa);
    await soltar();
    fila.agendar("esqueci", registrar(ordem, "esqueci 2"));
    fila.agendar("esqueci", registrar(ordem, "esqueci 3"));
    fila.agendar("avisos", registrar(ordem, "aviso"));

    primeiro.terminar();
    await fila.esvaziar(1000);

    expect(ordem.indexOf("aviso")).toBeLessThan(ordem.indexOf("esqueci 3"));
  });

  it("uma tarefa que falha é registrada e não para as outras", async () => {
    const aoFalhar = vi.fn();
    const fila = criarFila({ aoFalhar });
    const falha = tarefaControlada();
    const depois = tarefaControlada();
    fila.agendar("avisos", falha.tarefa);
    fila.agendar("avisos", depois.tarefa);
    await soltar();

    falha.falhar(new Error("provedor fora"));
    await soltar();

    expect(aoFalhar).toHaveBeenCalledWith("avisos", expect.objectContaining({ message: "provedor fora" }));
    expect(depois.iniciou).toHaveBeenCalledOnce();
    depois.terminar();
    expect(await fila.esvaziar(1000)).toBe(true);
  });

  it("uma tarefa que lança de forma síncrona também não derruba a fila", async () => {
    const aoFalhar = vi.fn();
    const fila = criarFila({ aoFalhar });
    fila.agendar("avisos", () => {
      throw new Error("explodiu");
    });
    const depois = tarefaControlada();
    fila.agendar("avisos", depois.tarefa);

    await soltar();

    expect(aoFalhar).toHaveBeenCalledOnce();
    expect(depois.iniciou).toHaveBeenCalledOnce();
    depois.terminar();
    await fila.esvaziar(1000);
  });

  it("uma tarefa que rejeita com algo que não é Error chega ao registro como Error", async () => {
    const aoFalhar = vi.fn();
    const fila = criarFila({ aoFalhar });
    fila.agendar("avisos", () => Promise.reject(new Error("texto solto")));
    // Uma tarefa que lança algo que não é Error (um texto), de um jeito que o lint não confunde com erro de código.
    fila.agendar(
      "avisos",
      () =>
        new Promise<void>((_resolver, rejeitar) => {
          rejeitar.call(null, "texto solto");
        }),
    );

    await fila.esvaziar(1000);

    expect(aoFalhar).toHaveBeenCalledTimes(2);
    expect(aoFalhar.mock.calls[1]?.[1]).toBeInstanceOf(Error);
  });

  it("um aoFalhar que lança não derruba a fila nem o processo", async () => {
    const naoTratadas: unknown[] = [];
    const aoRejeitar = (motivo: unknown) => naoTratadas.push(motivo);
    process.on("unhandledRejection", aoRejeitar);
    const fila = criarFila({
      aoFalhar: () => {
        throw new Error("o log falhou");
      },
    });
    const depois = tarefaControlada();
    fila.agendar("avisos", () => Promise.reject(new Error("provedor fora")));
    fila.agendar("avisos", depois.tarefa);

    await soltar();
    await soltar();
    process.off("unhandledRejection", aoRejeitar);

    expect(naoTratadas).toEqual([]);
    expect(depois.iniciou).toHaveBeenCalledOnce();
    depois.terminar();
    expect(await fila.esvaziar(1000)).toBe(true);
  });

  it("um aoDescartar que lança não quebra o agendar de quem estava só avisando", async () => {
    const fila = criarFila({
      maximoPorFaixa: { avisos: 1, esqueci: 1 },
      aoDescartar: () => {
        throw new Error("o log falhou");
      },
    });
    const rodando = tarefaControlada();
    fila.agendar("esqueci", rodando.tarefa);
    await soltar();
    fila.agendar("esqueci", () => Promise.resolve());

    const aceita = fila.agendar("esqueci", () => Promise.resolve());

    expect(aceita).toBe(false);
    rodando.terminar();
    await fila.esvaziar(1000);
  });

  it("o descarte vai ao log amostrado: uma vez por intervalo, com a contagem acumulada", async () => {
    let agora = 1_000_000;
    const aoDescartar = vi.fn();
    const fila = criarFila({
      maximoPorFaixa: { avisos: 1, esqueci: 1 },
      relogio: () => agora,
      aoDescartar,
      intervaloDoLogMs: 60_000,
    });
    const rodando = tarefaControlada();
    fila.agendar("esqueci", rodando.tarefa);
    await soltar();
    fila.agendar("esqueci", () => Promise.resolve());

    fila.agendar("esqueci", () => Promise.resolve());
    fila.agendar("esqueci", () => Promise.resolve());
    fila.agendar("esqueci", () => Promise.resolve());
    agora += 61_000;
    fila.agendar("esqueci", () => Promise.resolve());

    expect(aoDescartar).toHaveBeenCalledTimes(2);
    expect(aoDescartar).toHaveBeenNthCalledWith(1, "esqueci", 1);
    expect(aoDescartar).toHaveBeenNthCalledWith(2, "esqueci", 3);
    rodando.terminar();
    await fila.esvaziar(1000);
  });

  it("esvaziar espera as tarefas em andamento e as da fila", async () => {
    const fila = criarFila();
    const a = tarefaControlada();
    const b = tarefaControlada();
    fila.agendar("avisos", a.tarefa);
    fila.agendar("avisos", b.tarefa);
    await soltar();

    const esvaziou = fila.esvaziar(5000);
    a.terminar();
    await soltar();
    b.terminar();

    expect(await esvaziou).toBe(true);
  });

  it("esvaziar desiste no prazo e diz que sobrou trabalho", async () => {
    const fila = criarFila();
    const presa = tarefaControlada();
    fila.agendar("avisos", presa.tarefa);
    await soltar();

    const esvaziou = await fila.esvaziar(20);

    expect(esvaziou).toBe(false);
    presa.terminar();
  });

  it("esvaziar numa fila vazia responde na hora", async () => {
    expect(await criarFila().esvaziar(1000)).toBe(true);
  });

  it("depois de fechada, a fila não aceita mais nada (desligamento do servidor)", () => {
    const fila = criarFila();
    fila.fechar();

    expect(fila.agendar("avisos", () => Promise.resolve())).toBe(false);
  });
});

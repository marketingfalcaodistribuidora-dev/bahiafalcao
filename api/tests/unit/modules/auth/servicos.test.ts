// As filas de segundo plano do acesso (spec 002, T009; plano §1, decisão da fila; D33): uma para as
// tarefas que usam o banco (concorrência EXATAMENTE 2, porque o pool de administração tem 5 conexões),
// outra para o envio de e-mail (concorrência 5); cada uma com duas faixas, de 100 (avisos de segurança
// e convites) e de 20 ("esqueci a senha"). O que vai ao log é só o nome do evento e a faixa, nunca a
// mensagem do erro. Fechar as filas faz o agendar devolver `false`, e esvaziar respeita o prazo.
import { Writable } from "node:stream";
import pino from "pino";
import { describe, expect, it, vi } from "vitest";
import { FilaDeHash } from "../../../../src/modules/auth/fila-de-hash.js";
import { montarServicosDeAcesso } from "../../../../src/modules/auth/servicos.js";
import { EmailDeMemoria } from "../../../../src/modules/email/memoria.js";
import { mascarar } from "../../../../src/plugins/logs.js";
import { configuracaoDeTeste } from "../../app/apoio-app.js";

const relogio = { agora: () => 0 };

function montar() {
  const linhas: string[] = [];
  const destino = new Writable({
    write(pedaco: Buffer, _codificacao, pronto) {
      linhas.push(pedaco.toString("utf8"));
      pronto();
    },
  });
  const logger = pino({ level: "info", formatters: { log: (o) => mascarar(o) as Record<string, unknown> } }, destino);
  const servicos = montarServicosDeAcesso({
    logger,
    configuracao: configuracaoDeTeste(),
    relogio,
    pecas: {
      banco: {} as never,
      email: new EmailDeMemoria(),
      filaDeHash: new FilaDeHash({ concorrencia: 1, hashesPorSegundo: 10, relogio }),
      hashFalso: "hash-falso",
    },
  });
  return { ...servicos, log: () => linhas.join("") };
}

/** Uma tarefa que fica rodando até o teste mandar, e conta quantas começaram. */
function tarefaPresa() {
  let liberar!: () => void;
  const presa = new Promise<void>((resolver) => {
    liberar = resolver;
  });
  return {
    tarefa: () => presa,
    liberar: () => {
      liberar();
    },
  };
}

const deixarAndar = () => new Promise<void>((resolver) => setImmediate(resolver));

describe("concorrência e tamanho das filas", () => {
  it("a fila do banco roda 2 tarefas ao mesmo tempo; a de envio, 5", async () => {
    const { filas } = montar();
    const iniciadasDoBanco = vi.fn();
    const iniciadasDoEnvio = vi.fn();
    const presa = tarefaPresa();
    for (let i = 0; i < 6; i++) {
      filas.banco.agendar("avisos", () => {
        iniciadasDoBanco();
        return presa.tarefa();
      });
    }
    for (let i = 0; i < 8; i++) {
      filas.envio.agendar("avisos", () => {
        iniciadasDoEnvio();
        return presa.tarefa();
      });
    }

    await deixarAndar();

    expect(iniciadasDoBanco).toHaveBeenCalledTimes(2);
    expect(iniciadasDoEnvio).toHaveBeenCalledTimes(5);
    presa.liberar();
    await filas.esvaziar(1000);
  });

  it("a faixa dos avisos aceita 100 esperando; a do 'esqueci a senha', 20", async () => {
    const { filas } = montar();
    const presa = tarefaPresa();
    filas.envio.agendar("avisos", presa.tarefa);
    for (let i = 0; i < 4; i++) filas.envio.agendar("avisos", presa.tarefa);
    await deixarAndar(); // as 5 primeiras estão rodando: a fila está livre para esperar

    const avisos = Array.from({ length: 101 }, () => filas.envio.agendar("avisos", () => Promise.resolve()));
    const esqueci = Array.from({ length: 21 }, () => filas.envio.agendar("esqueci", () => Promise.resolve()));

    expect(avisos.filter(Boolean)).toHaveLength(100);
    expect(avisos[100]).toBe(false);
    expect(esqueci.filter(Boolean)).toHaveLength(20);
    expect(esqueci[20]).toBe(false);
    presa.liberar();
    await filas.esvaziar(2000);
  });
});

describe("o que vai ao log", () => {
  it("uma tarefa que falha registra só o evento, nunca a mensagem do erro (que pode ter endereço ou SQL)", async () => {
    const { filas, log } = montar();
    filas.envio.agendar("avisos", () =>
      Promise.reject(new Error("falhou para pessoa@exemplo.com: SELECT * FROM usuario")),
    );

    await filas.esvaziar(1000);

    expect(log()).toContain('"canal":"seguranca"');
    expect(log()).toContain("email_falhou");
    expect(log()).not.toContain("pessoa@exemplo.com");
    expect(log()).not.toContain("SELECT");
  });

  it("a fila cheia registra o descarte de forma amostrada, com a faixa e a quantidade", async () => {
    const { filas, log } = montar();
    const presa = tarefaPresa();
    for (let i = 0; i < 2; i++) filas.banco.agendar("esqueci", presa.tarefa);
    await deixarAndar();
    for (let i = 0; i < 20; i++) filas.banco.agendar("esqueci", () => Promise.resolve());

    const descartada = filas.banco.agendar("esqueci", () => Promise.resolve());
    filas.banco.agendar("esqueci", () => Promise.resolve());

    expect(descartada).toBe(false);
    const registros = log()
      .split("\n")
      .filter((linha) => linha.includes("fila_cheia"));
    expect(registros).toHaveLength(1);
    expect(JSON.parse(registros[0] ?? "{}")).toMatchObject({
      canal: "seguranca",
      evento: "fila_cheia",
      faixa: "esqueci",
    });
    presa.liberar();
    await filas.esvaziar(2000);
  });
});

describe("desligamento", () => {
  it("depois de fechar, agendar devolve false (o aviso é descartado, com rastro) e nada novo entra", () => {
    const { filas } = montar();

    filas.fechar();

    expect(filas.banco.agendar("avisos", () => Promise.resolve())).toBe(false);
    expect(filas.envio.agendar("avisos", () => Promise.resolve())).toBe(false);
  });

  it("esvaziar espera as duas filas e devolve true quando terminam", async () => {
    const { filas } = montar();
    const presa = tarefaPresa();
    filas.banco.agendar("avisos", presa.tarefa);
    filas.envio.agendar("avisos", presa.tarefa);
    const esvaziou = filas.esvaziar(5000);

    presa.liberar();

    expect(await esvaziou).toBe(true);
  });

  it("esvaziar desiste no prazo e devolve false se sobrou trabalho", async () => {
    const { filas } = montar();
    const presa = tarefaPresa();
    filas.envio.agendar("avisos", presa.tarefa);
    await deixarAndar();

    expect(await filas.esvaziar(20)).toBe(false);
    presa.liberar();
  });
});

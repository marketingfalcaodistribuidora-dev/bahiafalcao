// Desligamento com tarefas pendentes (spec 002, T009; D33; review-gate B): ao desligar, a API para de
// aceitar tarefas, ESPERA as pendentes (com prazo) e só então fecha o banco. O Fastify roda os hooks
// `onClose` na ordem inversa da do registro; por isso o fechamento do banco e o esvaziamento das filas
// ficam num hook só, na ordem certa. Sem isso, o registro de atividade pendente falhava em silêncio.
import { Writable } from "node:stream";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { montarApp } from "../../../src/app.js";
import { registrarAtividade } from "../../../src/modules/atividades/atividades.js";
import { FilaDeHash } from "../../../src/modules/auth/fila-de-hash.js";
import { EmailDeMemoria } from "../../../src/modules/email/memoria.js";
import { criarBanco, type Banco } from "../../../src/shared/banco.js";
import { configuracaoDeTeste } from "../../unit/app/apoio-app.js";
import { criarBancoDoArquivo, type BancoDoArquivo } from "../../apoio/banco.js";
import { AGORA_DE_TESTE } from "../../apoio/fabricas.js";

let doArquivo: BancoDoArquivo;
let observador: Banco;

beforeAll(async () => {
  doArquivo = await criarBancoDoArquivo();
  observador = criarBanco({ url: doArquivo.url, conexoes: { publico: 1, administracao: 2 } });
});
afterAll(async () => {
  await observador.fechar();
  await doArquivo.apagar();
});

const relogio = { agora: () => AGORA_DE_TESTE.getTime() };

/** Uma API com o acesso ligado, com o PRÓPRIO banco (que o `aoFechar` fecha, como no servidor de verdade). */
async function subirApi(prazoDoDesligamentoMs?: number, antesDeFecharOBanco: () => unknown = () => undefined) {
  const linhasDoLog: string[] = [];
  const bancoDaApi = criarBanco({ url: doArquivo.url, conexoes: { publico: 1, administracao: 2 } });
  const app = await montarApp({
    configuracao: configuracaoDeTeste(),
    destinoDoLog: new Writable({
      write(pedaco: Buffer, _codificacao, pronto) {
        linhasDoLog.push(pedaco.toString("utf8"));
        pronto();
      },
    }),
    relogio,
    ...(prazoDoDesligamentoMs !== undefined && { prazoDoDesligamentoMs }),
    verificarBanco: () => Promise.resolve(),
    acesso: {
      banco: bancoDaApi.administracao,
      email: new EmailDeMemoria(),
      filaDeHash: new FilaDeHash({ concorrencia: 1, hashesPorSegundo: 10, relogio }),
      hashFalso: "hash-falso",
    },
    aoFechar: () => {
      antesDeFecharOBanco();
      return bancoDaApi.fechar();
    },
  });
  await app.ready();
  return { app, bancoDaApi, log: () => linhasDoLog.join("") };
}

describe("desligar com tarefas pendentes", () => {
  it("o registro agendado ainda é gravado: as filas esvaziam ANTES de o banco fechar", async () => {
    const { app, bancoDaApi } = await subirApi();
    // A tarefa fica em andamento até o teste liberar, DEPOIS de o desligamento já ter começado.
    let liberar!: () => void;
    const portao = new Promise<void>((resolver) => {
      liberar = resolver;
    });
    app.filasDeTarefas.banco.agendar("avisos", async () => {
      await portao;
      await registrarAtividade(bancoDaApi.administracao, {
        usuarioId: null,
        acao: "gravada_no_desligamento",
        agora: AGORA_DE_TESTE,
      });
    });

    const fechando = app.close();
    liberar();
    await fechando;

    expect(await observador.administracao.atividade.count({ where: { acao: "gravada_no_desligamento" } })).toBe(1);
  });

  it("depois de desligar, nenhuma tarefa nova entra (o aviso é descartado, com rastro)", async () => {
    const { app } = await subirApi();

    await app.close();

    expect(app.filasDeTarefas.banco.agendar("avisos", () => Promise.resolve())).toBe(false);
    expect(app.filasDeTarefas.envio.agendar("avisos", () => Promise.resolve())).toBe(false);
  });

  it("sem tarefas pendentes, as filas já estão vazias e o desligamento não registra pendência", async () => {
    const { app, log } = await subirApi();

    const vazias = await app.filasDeTarefas.esvaziar(1000);
    await app.close();

    expect(vazias).toBe(true);
    expect(log()).not.toContain("fila_pendente_no_desligamento");
  });

  it("estourou o prazo com trabalho sobrando: registra `fila_pendente_no_desligamento` no log de segurança", async () => {
    const { app, log } = await subirApi(20);
    let liberar!: () => void;
    const presa = new Promise<void>((resolver) => {
      liberar = resolver;
    });
    app.filasDeTarefas.envio.agendar("avisos", () => presa);

    await app.close();
    liberar();

    const linha =
      log()
        .split("\n")
        .find((l) => l.includes("fila_pendente_no_desligamento")) ?? "";
    expect(JSON.parse(linha)).toMatchObject({ canal: "seguranca", evento: "fila_pendente_no_desligamento" });
  });
});
describe("desligar com a limpeza em andamento (T015)", () => {
  const VENCIDA_EM = new Date("2026-11-24T10:00:00Z");
  const semearVencidas = (quantas: number) =>
    observador.administracao.$executeRaw`
      INSERT INTO tentativa_desconhecida (chave, falhas, primeira_falha_em)
      SELECT 'vencida-' || n, 1, ${VENCIDA_EM}::timestamptz FROM generate_series(1, ${quantas}::int) n`;

  it("o lote em andamento termina ANTES de o banco fechar", async () => {
    await semearVencidas(1);
    const ordem: string[] = [];
    const { app, log } = await subirApi(undefined, () => ordem.push("banco fechado"));
    // Uma trava de tabela prende o lote no meio até o teste soltar, DEPOIS de o desligamento começar.
    const trava = new pg.Client({ connectionString: doArquivo.url });
    await trava.connect();
    await trava.query("BEGIN");
    await trava.query("LOCK TABLE tentativa_desconhecida IN ACCESS EXCLUSIVE MODE");
    const limpando = app.limpeza.limpar().then(() => ordem.push("limpeza terminou"));
    await vi.waitFor(async () => {
      const { rows } = await trava.query("SELECT 1 FROM pg_locks WHERE NOT granted");
      expect(rows).toHaveLength(1);
    });

    const fechando = app.close();
    await trava.query("COMMIT");
    await trava.end();
    await Promise.all([fechando, limpando]);

    expect(ordem).toEqual(["limpeza terminou", "banco fechado"]);
    expect(log()).not.toContain("limpeza_falhou");
    expect(await observador.administracao.tentativaDesconhecida.count()).toBe(0);
  });

  it("a limpeza para em paralelo com as filas: nenhum lote novo começa enquanto elas esvaziam", async () => {
    await semearVencidas(20_000);
    const { app, log } = await subirApi();
    const limpando = app.limpeza.limpar();
    // Esta tarefa só acaba quando a limpeza acaba: se a fila fosse esperada primeiro, tudo seria apagado antes.
    app.filasDeTarefas.banco.agendar("avisos", async () => {
      await limpando;
    });

    await app.close();

    expect(await observador.administracao.tentativaDesconhecida.count()).toBeGreaterThan(0);
    expect(log()).not.toContain("limpeza_falhou");
    expect(log()).not.toContain("fila_pendente_no_desligamento");
  });
});

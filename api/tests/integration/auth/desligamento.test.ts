// Desligamento com tarefas pendentes (spec 002, T009; D33; review-gate B): ao desligar, a API para de
// aceitar tarefas, ESPERA as pendentes (com prazo) e só então fecha o banco. O Fastify roda os hooks
// `onClose` na ordem inversa da do registro; por isso o fechamento do banco e o esvaziamento das filas
// ficam num hook só, na ordem certa. Sem isso, o registro de atividade pendente falhava em silêncio.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
async function subirApi() {
  const bancoDaApi = criarBanco({ url: doArquivo.url, conexoes: { publico: 1, administracao: 2 } });
  const app = await montarApp({
    configuracao: configuracaoDeTeste(),
    relogio,
    verificarBanco: () => Promise.resolve(),
    acesso: {
      banco: bancoDaApi.administracao,
      email: new EmailDeMemoria(),
      filaDeHash: new FilaDeHash({ concorrencia: 1, hashesPorSegundo: 10, relogio }),
      hashFalso: "hash-falso",
    },
    aoFechar: () => bancoDaApi.fechar(),
  });
  await app.ready();
  return { app, bancoDaApi };
}

describe("desligar com tarefas pendentes", () => {
  it("o registro agendado ainda é gravado: as filas esvaziam ANTES de o banco fechar", async () => {
    const { app, bancoDaApi } = await subirApi();
    app.filasDeTarefas.banco.agendar("avisos", async () => {
      // Ainda rodando quando o desligamento começa.
      await new Promise<void>((resolver) => setTimeout(resolver, 150));
      await registrarAtividade(bancoDaApi.administracao, {
        usuarioId: null,
        acao: "gravada_no_desligamento",
        agora: AGORA_DE_TESTE,
      });
    });

    await app.close();

    expect(await observador.administracao.atividade.count({ where: { acao: "gravada_no_desligamento" } })).toBe(1);
  });

  it("depois de desligar, nenhuma tarefa nova entra (o aviso é descartado, com rastro)", async () => {
    const { app } = await subirApi();

    await app.close();

    expect(app.filasDeTarefas.banco.agendar("avisos", () => Promise.resolve())).toBe(false);
    expect(app.filasDeTarefas.envio.agendar("avisos", () => Promise.resolve())).toBe(false);
  });

  it("sem tarefas pendentes, desliga na hora", async () => {
    const { app } = await subirApi();
    const inicio = Date.now();

    await app.close();

    expect(Date.now() - inicio).toBeLessThan(2000);
  });
});

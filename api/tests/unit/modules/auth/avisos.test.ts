// Avisos por e-mail (spec 002, T009; RN19, RN24; CA7.10; D33): saem pela fila, depois da resposta, e uma
// falha de envio nunca vira erro de quem fez a ação. Se a fila de envio recusa (cheia ou fechada), o
// aviso é descartado e fica o rastro em `atividade` (`aviso_descartado`) e no log de segurança, gravado
// pela fila do BANCO (nunca direto no pool, que tem só 5 conexões). Se ela também recusa, só o log.
import { Writable } from "node:stream";
import pino from "pino";
import { describe, expect, it, vi } from "vitest";
import { criarAvisos } from "../../../../src/modules/auth/avisos.js";
import type { EmailSender } from "../../../../src/modules/email/email.js";
import { FilaDeTarefas } from "../../../../src/modules/email/fila-de-tarefas.js";
import { EmailDeMemoria } from "../../../../src/modules/email/memoria.js";
import { ligacoesDaAdmin } from "../../../../src/modules/email/modelos.js";
import { criarLogDeSeguranca } from "../../../../src/modules/seguranca/seguranca.js";
import { mascarar } from "../../../../src/plugins/logs.js";
import { configuracaoDeTeste } from "../../app/apoio-app.js";

const configuracao = configuracaoDeTeste().acesso;
const relogio = { agora: () => 0 };
const QUEM = { usuarioId: "u-1", nome: "Ana", email: "ana@exemplo.com", ip: "203.0.113.7", requisicaoId: "r-1" };

const novaFila = (maximo = 100) =>
  new FilaDeTarefas({ concorrencia: 2, maximoPorFaixa: { avisos: maximo, esqueci: 20 }, relogio: () => 0 });

function montar(ajustes: { email?: EmailSender; filaDeEnvio?: FilaDeTarefas; filaDoBanco?: FilaDeTarefas } = {}) {
  const linhas: string[] = [];
  const destino = new Writable({
    write(pedaco: Buffer, _codificacao, pronto) {
      linhas.push(pedaco.toString("utf8"));
      pronto();
    },
  });
  const logger = pino({ level: "info", formatters: { log: (o) => mascarar(o) as Record<string, unknown> } }, destino);
  const criar = vi.fn(() => Promise.resolve({}));
  const banco = { atividade: { create: criar } } as never;
  const email = new EmailDeMemoria();
  const filaDeEnvio = ajustes.filaDeEnvio ?? novaFila();
  const filaDoBanco = ajustes.filaDoBanco ?? novaFila();
  const avisos = criarAvisos({
    banco,
    email: ajustes.email ?? email,
    filaDeEnvio,
    filaDoBanco,
    ligacoes: ligacoesDaAdmin(configuracao.urlDaAdmin),
    configuracao,
    relogio,
    seguranca: criarLogDeSeguranca(logger),
  });
  return { avisos, email, criar, filaDeEnvio, filaDoBanco, log: () => linhas.join("") };
}

describe("aviso de conta bloqueada", () => {
  it("manda o e-mail pela fila, com o endereço e o assunto certos, e registra o envio sem o endereço", async () => {
    const { avisos, email, filaDeEnvio, log } = montar();

    avisos.contaBloqueada(QUEM);
    await filaDeEnvio.esvaziar(1000);

    expect(email.enviadas).toHaveLength(1);
    expect(email.enviadas[0]).toMatchObject({
      para: "ana@exemplo.com",
      assunto: "Sua conta da administração Falcão foi bloqueada por um tempo",
    });
    expect(log()).toContain("email_enviado");
    expect(log()).not.toContain("ana@exemplo.com");
  });

  it("não envia nada na hora: o agendar só entrega à fila (a resposta não espera)", () => {
    const { avisos, email } = montar();

    avisos.contaBloqueada(QUEM);

    expect(email.enviadas).toHaveLength(0);
  });

  it("se o envio falha, não lança, e o log de segurança registra `email_falhou` sem a mensagem do erro", async () => {
    const falha: EmailSender = { enviar: () => Promise.reject(new Error("recusado para ana@exemplo.com")) };
    const { avisos, filaDeEnvio, criar, log } = montar({ email: falha });

    avisos.contaBloqueada(QUEM);
    await filaDeEnvio.esvaziar(1000);

    expect(log()).toContain("email_falhou");
    expect(log()).not.toContain("ana@exemplo.com");
    expect(criar).not.toHaveBeenCalled();
  });
});

describe("fila de envio cheia ou fechada: o aviso é descartado, com rastro (D33)", () => {
  it("grava `aviso_descartado` em atividade (sem e-mail) pela fila do banco e registra no log de segurança", async () => {
    const filaDeEnvio = novaFila(0);
    const { avisos, criar, filaDoBanco, email, log } = montar({ filaDeEnvio });

    avisos.contaBloqueada(QUEM);
    await filaDoBanco.esvaziar(1000);

    expect(email.enviadas).toHaveLength(0);
    expect(criar).toHaveBeenCalledOnce();
    const dados = (criar.mock.calls as unknown as [{ data: Record<string, unknown> }][])[0]?.[0].data;
    expect(dados).toMatchObject({ usuarioId: "u-1", acao: "aviso_descartado", ip: "203.0.113.7" });
    expect(JSON.stringify(dados)).not.toContain("ana@exemplo.com");
    expect(log()).toContain("aviso_descartado");
  });

  it("com a fila de envio fechada (desligamento) também deixa o rastro", async () => {
    const filaDeEnvio = novaFila();
    filaDeEnvio.fechar();
    const { avisos, criar, filaDoBanco } = montar({ filaDeEnvio });

    avisos.contaBloqueada(QUEM);
    await filaDoBanco.esvaziar(1000);

    expect(criar).toHaveBeenCalledOnce();
  });

  it("se a fila do banco também recusa, sobra só o log de segurança (`atividade_descartada`)", async () => {
    const filaDoBanco = novaFila(0);
    const { avisos, criar, log } = montar({ filaDeEnvio: novaFila(0), filaDoBanco });

    avisos.contaBloqueada(QUEM);
    await filaDoBanco.esvaziar(1000);

    expect(criar).not.toHaveBeenCalled();
    expect(log()).toContain("aviso_descartado");
    expect(log()).toContain("atividade_descartada");
  });

  it("se gravar o rastro falha, registra `atividade_falhou` e não lança", async () => {
    const { avisos, criar, filaDoBanco, log } = montar({ filaDeEnvio: novaFila(0) });
    criar.mockRejectedValueOnce(new Error("banco fora"));

    avisos.contaBloqueada(QUEM);
    await filaDoBanco.esvaziar(1000);

    expect(log()).toContain("atividade_falhou");
    expect(log()).not.toContain("banco fora");
  });
});

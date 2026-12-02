// Monta a API (spec 000; plano §1 e §3): plugins e rotas, sem abrir a porta (isso é do servidor.ts).
// Os testes chamam montarApp e usam app.inject, sem rede.
import cookie from "@fastify/cookie";
import Fastify, { type FastifyInstance } from "fastify";
import { serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import type { DestinationStream } from "pino";
import { z } from "zod";
import type { Configuracao } from "./config/env.js";
import type { Autenticar } from "./modules/auth/autenticacao.js";
import { registrarRotasDeAuth } from "./modules/auth/rotas.js";
import { montarServicosDeAcesso, PRAZO_DO_DESLIGAMENTO_MS, type PecasDeAcesso } from "./modules/auth/servicos.js";
import { registrarRotasDeMinhaConta } from "./modules/minha-conta/rotas.js";
import { registrarRotasDeUsuarios } from "./modules/usuarios/rotas.js";
import { criarProntidao } from "./modules/saude/prontidao.js";
import { criarLogDeSeguranca } from "./modules/seguranca/seguranca.js";
import { registrarRotasDeSaude } from "./modules/saude/rotas.js";
import { registrarAcesso } from "./plugins/acesso.js";
import { derivarSubchaves } from "./plugins/csrf.js";
import { registrarErros } from "./plugins/erros.js";
import { opcoesDoLog } from "./plugins/logs.js";
import { geradorDeId } from "./plugins/request-id.js";
import { registrarSeguranca } from "./plugins/seguranca.js";
import { relogioDoSistema, type Relogio } from "./shared/relogio.js";

// Mensagens de validação em português, para a tela mostrar como vieram.
z.config(z.locales.ptBR());

export interface DependenciasDaApp {
  configuracao: Configuracao;
  /** Para onde vai o log (padrão: saída padrão). Os testes passam um destino em memória. */
  destinoDoLog?: DestinationStream;
  /** Confere se o banco responde (usado pelo /health/ready); rejeita se não. */
  verificarBanco: () => Promise<void>;
  relogio?: Relogio;
  /**
   * Quem é a pessoa do cookie de sessão (ver `criarAutenticacao`). Sem ele, nenhuma sessão vale:
   * falha fechado, e toda rota que não é pública responde 401.
   */
  autenticar?: Autenticar;
  /**
   * Liga as rotas e os serviços de acesso (login, logout...). Sem isso a API sobe só com as rotas de
   * saúde, o que serve aos testes que não precisam do banco.
   */
  acesso?: PecasDeAcesso;
  /** Quanto o desligamento espera as filas de segundo plano (padrão 5 s; os testes passam um prazo curto). */
  prazoDoDesligamentoMs?: number;
  /** O que fechar quando a API desliga (ex.: as conexões com o banco). */
  aoFechar?: () => Promise<void>;
}

/**
 * Monta a API. É assíncrona porque espera os plugins de segurança carregarem: os hooks deles
 * (limite, CORS, cabeçalhos) só alcançam as rotas registradas depois.
 */
export async function montarApp({
  configuracao,
  destinoDoLog,
  verificarBanco,
  relogio = relogioDoSistema,
  autenticar = () => Promise.resolve(null),
  acesso,
  prazoDoDesligamentoMs = PRAZO_DO_DESLIGAMENTO_MS,
  aoFechar,
}: DependenciasDaApp): Promise<FastifyInstance> {
  const app = Fastify({
    logger: opcoesDoLog(configuracao.nivelDoLog, destinoDoLog),
    genReqId: geradorDeId(configuracao.proxiesConfiaveis),
    // IP real do cliente só quando a conexão vem de um proxy da lista (CA4.5). Sem lista, o
    // X-Forwarded-For é ignorado e vale o endereço da conexão.
    trustProxy: configuracao.proxiesConfiaveis.length ? configuracao.proxiesConfiaveis : false,
    // O id vem do genReqId (que só aceita o do proxy confiável), nunca direto do cabeçalho.
    requestIdHeader: false,
    // Corpo: até 100 KB por padrão (cada rota pode mudar). Conexões lentas são cortadas.
    bodyLimit: 100 * 1024,
    connectionTimeout: 10_000,
    requestTimeout: 30_000,
    // __proto__ ou constructor no corpo JSON: recusado (400), em vez de removido em silêncio.
    onProtoPoisoning: "error",
    onConstructorPoisoning: "error",
  });

  // Zod valida a entrada e serializa a saída: só sai o que o schema de resposta declara.
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  // A API só aceita JSON (RN6): sem o leitor de texto puro que o Fastify traz por padrão, outro
  // formato recebe 415. Os envios de arquivo (Fases 3 e 5) registram o próprio leitor.
  app.removeContentTypeParser("text/plain");
  app.addHook("onRequest", async (pedido, resposta) => {
    void resposta.header("x-request-id", pedido.id);
  });
  // Antes de qualquer plugin que crie rotas: a rota do CORS também passa pela conferência.
  const seguranca = criarLogDeSeguranca(app.log);
  registrarAcesso(app, {
    autenticar,
    origensDaAdmin: configuracao.acesso.origensDaAdmin,
    chaveCsrf: derivarSubchaves(configuracao.acesso.segredo).csrf,
    seguranca,
  });
  // O cookie de sessão é opaco (não assinado): lê-se o valor e o banco decide se vale.
  await app.register(cookie);
  await registrarSeguranca(app, configuracao);
  registrarErros(app);

  registrarRotasDeSaude(app, criarProntidao({ verificarBanco, relogio }));
  if (acesso) {
    const servicos = montarServicosDeAcesso({ logger: app.log, configuracao, relogio, pecas: acesso });
    app.decorate("filasDeTarefas", servicos.filas);
    app.decorate("limpeza", servicos.limpeza);
    registrarRotasDeAuth(app, {
      login: servicos.login,
      credenciais: servicos.credenciais,
      configuracao: configuracao.acesso,
    });
    registrarRotasDeUsuarios(app, { usuarios: servicos.usuarios });
    registrarRotasDeMinhaConta(app, { minhaConta: servicos.minhaConta, configuracao: configuracao.acesso });
    // UM hook só: o Fastify roda os `onClose` na ordem INVERSA da do registro, então dois hooks
    // fechariam o banco antes de esvaziar as filas. Aqui a ordem é: parar de aceitar, esperar os avisos e
    // registros pendentes (com prazo) e, ao mesmo tempo, o lote da limpeza em andamento (que o próprio corte do
    // banco limita: 2 s por conexão e 5 s por comando), e só então fechar o banco.
    app.addHook("onClose", async () => {
      servicos.filas.fechar();
      const [esvaziou] = await Promise.all([servicos.filas.esvaziar(prazoDoDesligamentoMs), servicos.limpeza.parar()]);
      // Passou o prazo com trabalho sobrando: avisos e registros se perdem; deixa o rastro (D33).
      if (!esvaziou) seguranca.registrar("fila_pendente_no_desligamento");
      await aoFechar?.();
    });
  } else if (aoFechar) {
    app.addHook("onClose", aoFechar);
  }
  // Desligamento gracioso (CA1.4): a partir do pedido de desligar, as respostas saem com
  // "Connection: close", para o cliente fechar a conexão em vez de mantê-la aberta (keep-alive)
  // e segurar o desligamento. O Fastify espera as requisições em andamento terminarem e só
  // então roda o aoFechar (ex.: fechar as conexões com o banco).
  let desligando = false;
  app.addHook("preClose", (pronto) => {
    desligando = true;
    pronto();
  });
  app.addHook("onSend", (_pedido, resposta, corpo, pronto) => {
    if (desligando) void resposta.header("connection", "close");
    pronto(null, corpo);
  });
  return app;
}

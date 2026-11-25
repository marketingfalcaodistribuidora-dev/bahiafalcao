// Liga a API de verdade (spec 000, T011; CA1.1–CA1.4): lê a configuração, cria o banco, monta a
// API e abre a porta. Separado do server.ts (a porta de entrada do processo) para ser testado.
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import { montarApp } from "./app.js";
import { availableParallelism } from "node:os";
import { criarAutenticacao } from "./modules/auth/autenticacao.js";
import { concorrenciaDeHash, FilaDeHash } from "./modules/auth/fila-de-hash.js";
import { criarHashFalso } from "./modules/auth/senha.js";
import { criarEmailDoMailpit } from "./modules/email/mailpit.js";
import { criarEmailDoResend } from "./modules/email/resend.js";
import { avisosDoAmbiente } from "./config/avisos.js";
import { lerConfiguracao, type Configuracao } from "./config/env.js";
import type { EmailSender } from "./modules/email/email.js";
import { criarBanco, verificadorDoBanco, type Banco } from "./shared/banco.js";
import { relogioDoSistema } from "./shared/relogio.js";

/** O adaptador de e-mail da configuração: Resend em produção, Mailpit no ambiente local. */
function criarEmail({ email }: Configuracao): EmailSender {
  if (email.provedor === "resend" && email.resendApiKey) {
    return criarEmailDoResend({ chave: email.resendApiKey, remetente: email.remetente });
  }
  return criarEmailDoMailpit({
    url: email.mailpitUrl,
    remetente: email.remetente,
    ...(email.mailpitAuth && { auth: email.mailpitAuth }),
  });
}

export interface Servidor {
  app: FastifyInstance;
  banco: Banco;
  /** Endereço em que a API escuta, ex.: http://127.0.0.1:3333 */
  endereco: string;
  /** Desliga: termina as requisições em andamento e fecha as conexões com o banco. */
  encerrar(): Promise<void>;
}

/**
 * Sobe a API. Com configuração inválida, rejeita com ErroDeConfiguracao (que cita só os nomes
 * das variáveis). `registrarExtras` é só para os testes acrescentarem rotas antes de abrir a porta.
 * Se a porta não abrir (ocupada, sem permissão), fecha o que já abriu, inclusive o banco.
 */
export async function iniciarServidor(
  env: Record<string, string | undefined>,
  registrarExtras?: (app: FastifyInstance, banco: Banco) => void,
): Promise<Servidor> {
  const configuracao = lerConfiguracao(env);
  // O log nasce com o app, depois do banco: o aviso de erro no pool usa o app quando existir.
  const destino: { log?: FastifyBaseLogger } = {};
  const banco = criarBanco({
    url: configuracao.urlDoBanco,
    aoErroNoPool: (dados) => {
      destino.log?.error(dados, "erro numa conexão ociosa do banco");
    },
  });
  const relogio = relogioDoSistema;
  const app = await montarApp({
    configuracao,
    relogio,
    verificarBanco: verificadorDoBanco(banco),
    acesso: {
      banco: banco.administracao,
      email: criarEmail(configuracao),
      filaDeHash: new FilaDeHash({
        concorrencia: concorrenciaDeHash(availableParallelism()),
        hashesPorSegundo: configuracao.acesso.limiteHashesPorSegundo,
        relogio,
      }),
      // Criado na subida, então já nasce com os parâmetros atuais.
      hashFalso: await criarHashFalso(),
    },
    autenticar: criarAutenticacao({
      cliente: banco.administracao,
      configuracao: configuracao.acesso.sessao,
      relogio,
      aoFalhar: (falha) => {
        destino.log?.warn(falha, "não foi possível renovar a sessão");
      },
    }),
    aoFechar: () => banco.fechar(),
  });
  destino.log = app.log;
  for (const aviso of avisosDoAmbiente(env)) app.log.warn(aviso);
  registrarExtras?.(app, banco);

  try {
    await app.listen({ host: configuracao.endereco, port: configuracao.porta });
  } catch (erro) {
    await app.close();
    throw erro;
  }
  // Com PORTA=0 o sistema escolhe a porta; ela é lida do servidor já aberto.
  const aberto = app.server.address();
  const porta = typeof aberto === "object" && aberto !== null ? aberto.port : configuracao.porta;
  return {
    app,
    banco,
    endereco: `http://${configuracao.endereco}:${String(porta)}`,
    encerrar: () => app.close(),
  };
}

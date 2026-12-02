// Formato único de erro (spec 000, T008; CA2.1–CA2.6; RN1 e RN2). Toda falha vira
// { "erro": "codigo_maquina", "mensagem": "texto para pessoas", "campos": { … } }
// (campos só quando há), sem stack trace, SQL ou detalhe interno. O erro inesperado é
// registrado no log com o tipo, o id da requisição e a pilha, mas nunca com a mensagem,
// que pode trazer dados pessoais.
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { hasZodFastifySchemaValidationErrors } from "fastify-type-provider-zod";
import {
  ErroDeDominio,
  ErroDeValidacao,
  ErroIndisponivel,
  ErroMuitoGrande,
  ErroNaoEncontrado,
  ErroTipoNaoSuportado,
  type TipoDaTransacao,
} from "../shared/erros.js";
import { codigoDoPostgres, traduzirErroDoBanco } from "../shared/erros-do-banco.js";

const MENSAGEM_DO_ERRO_INTERNO = "Algo deu errado do nosso lado. Tente de novo em instantes.";

function responder(resposta: FastifyReply, erro: ErroDeDominio): FastifyReply {
  const corpo = Object.keys(erro.campos).length
    ? { erro: erro.codigo, mensagem: erro.message, campos: erro.campos }
    : { erro: erro.codigo, mensagem: erro.message };
  if (erro instanceof ErroIndisponivel && erro.retryAfterSegundos !== undefined) {
    void resposta.header("retry-after", String(erro.retryAfterSegundos));
  }
  return resposta.code(erro.status).type("application/json; charset=utf-8").send(corpo);
}

/** "/endereco/cep" → "endereco.cep"; a raiz do corpo fica vazia. */
const nomeDoCampo = (caminho: string) => caminho.replace(/^\//, "").replaceAll("/", ".");

/** Os erros de validação do Zod, campo a campo, com as mensagens em português. */
function camposInvalidos(validacao: { keyword: string; instancePath: string; message?: string; params: unknown }[]) {
  const campos: Record<string, string> = {};
  for (const problema of validacao) {
    const chaves = (problema.params as { keys?: unknown }).keys;
    if (problema.keyword === "unrecognized_keys" && Array.isArray(chaves)) {
      for (const chave of chaves)
        campos[[nomeDoCampo(problema.instancePath), String(chave)].filter(Boolean).join(".")] ??=
          "Campo não permitido.";
      continue;
    }
    campos[nomeDoCampo(problema.instancePath) || "corpo"] ??= problema.message ?? "Valor inválido.";
  }
  return campos;
}

/** O erro em forma de erro de domínio, ou null se for inesperado (500). */
function comoErroDeDominio(erro: FastifyError): ErroDeDominio | null {
  const traduzido = traduzirErroDoBanco(erro);
  if (traduzido instanceof ErroDeDominio) return traduzido;
  if (hasZodFastifySchemaValidationErrors(erro)) return new ErroDeValidacao(camposInvalidos(erro.validation));
  if (erro.code === "FST_ERR_CTP_BODY_TOO_LARGE") return new ErroMuitoGrande();
  if (erro.code === "FST_ERR_CTP_INVALID_MEDIA_TYPE") return new ErroTipoNaoSuportado();
  // JSON quebrado, corpo vazio, __proto__ ou constructor no corpo: o Fastify recusa com 400.
  if (erro.statusCode === 400) return new ErroDeValidacao();
  return null;
}

/** Um quadro real da pilha termina na posição no código: arquivo:linha:coluna. */
const QUADRO_DA_PILHA = /^\s+at .+:\d+:\d+\)?$/;

/**
 * Da pilha, só as linhas de localização no código. A mensagem pode ter várias linhas com dados
 * (as do Prisma listam os argumentos, como e-mails), e uma delas pode até imitar uma linha da
 * pilha: o cabeçalho "Nome: mensagem" é descartado inteiro antes de filtrar os "at ...".
 * Se a pilha não começa por esse cabeçalho (nome ou mensagem trocados depois de criado o erro),
 * não há como separar a mensagem com segurança: a pilha fica de fora (falha fechada).
 */
function pilhaSemMensagem(erro: Error): { pilha: string } | { pilhaDescartada: true } {
  const pilha = erro.stack ?? "";
  const cabecalho = erro.message ? `${erro.name}: ${erro.message}` : erro.name;
  if (!pilha.startsWith(cabecalho)) return { pilhaDescartada: true };
  const quadros = pilha
    .slice(cabecalho.length)
    .split("\n")
    // Só quadros reais: terminam na posição no código (arquivo:linha:coluna).
    .filter((linha) => QUADRO_DA_PILHA.test(linha));
  return { pilha: quadros.join("\n") };
}

/** Os códigos do erro, que não são sensíveis e ajudam no diagnóstico (ex.: P2010 e 42P01). */
function codigosDoErro(erro: FastifyError): { codigo?: string; codigoDoBanco?: string } {
  const doBanco = codigoDoPostgres(erro);
  return {
    ...(typeof erro.code === "string" && { codigo: erro.code }),
    ...(doBanco !== undefined && { codigoDoBanco: doBanco }),
  };
}

/**
 * O P2028 vira 503 para o cliente, mas o log diz o tipo: "transação fechada" é defeito de programação (error); não
 * começar ou vencer o prazo é passageiro (warn). Só o código e o tipo, nunca a mensagem do Prisma.
 */
function registrarTransacao(pedido: FastifyRequest, transacao: TipoDaTransacao): void {
  const dados = { codigo: "P2028", transacao };
  if (transacao === "transacao_fechada") pedido.log.error(dados, "transação interativa usada depois de fechada");
  else pedido.log.warn(dados, "transação interativa recusada pelo banco");
}

export function registrarErros(app: FastifyInstance): void {
  // O limite de requisições vale também para rota que não existe (contra varredura de rotas).
  app.setNotFoundHandler({ preHandler: app.rateLimit() }, (_pedido, resposta) =>
    responder(resposta, new ErroNaoEncontrado()),
  );

  app.setErrorHandler((erro: FastifyError, pedido, resposta) => {
    const deDominio = comoErroDeDominio(erro);
    if (deDominio instanceof ErroIndisponivel && deDominio.transacao) registrarTransacao(pedido, deDominio.transacao);
    if (deDominio) return responder(resposta, deDominio);

    pedido.log.error({ tipo: erro.name, ...codigosDoErro(erro), ...pilhaSemMensagem(erro) }, "erro inesperado");
    return resposta
      .code(500)
      .type("application/json; charset=utf-8")
      .send({ erro: "erro_interno", mensagem: MENSAGEM_DO_ERRO_INTERNO });
  });
}

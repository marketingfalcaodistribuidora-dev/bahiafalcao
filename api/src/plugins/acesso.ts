// Acesso obrigatório em toda rota (spec 000, T010; CA5.2, CA5.5; RN5; plano §3, "Acesso").
// - Toda rota declara config.acesso (publico, logado, editor ou admin) e o schema de resposta,
//   com pelo menos uma resposta de sucesso (2xx). Faltou algo: o servidor não sobe, e o erro
//   cita a rota.
// - Exceções só nesta lista fechada, por método e URL exatos (rotas criadas por plugins que não
//   têm schema de resposta). Elas recebem acesso "publico".
// - Rota que não é "publico" confere a sessão e o papel (Fase 1, T008): sem cookie, 401
//   `nao_autenticado`; cookie que não vale, 401 `sessao_expirada`; papel que não alcança, 403
//   `sem_permissao`. Escrita confere ainda a Origin (e, nas autenticadas, o token anti-CSRF).
//   A ORDEM é a da spec (CA3.12): 401 (sessão) → 403 (papel) → 403 (origem e token) → 400 (corpo).
//   Tudo roda no preParsing, antes de ler o corpo; a validação do corpo (400) vem depois.
// - A lista das rotas registradas alimenta a matriz de autorização dos testes.
import type { FastifyInstance, FastifyReply, FastifyRequest, HTTPMethods } from "fastify";
import type { Autenticacao, Autenticar } from "../modules/auth/autenticacao.js";
import { NOME_DO_COOKIE, opcoesDoCookie } from "../modules/auth/sessoes.js";
import type { LogDeSeguranca } from "../modules/seguranca/seguranca.js";
import { ErroCsrfInvalido, ErroNaoAutenticado, ErroSemPermissao, ErroSessaoExpirada } from "../shared/erros.js";
import { conferirCsrfDaSessao, conferirOrigem, ehMetodoDeEscrita } from "./csrf.js";

export type Acesso = "publico" | "logado" | "editor" | "admin";

declare module "fastify" {
  interface FastifyContextConfig {
    /** Quem pode acessar a rota. Obrigatório em toda rota. */
    acesso?: Acesso;
  }
  interface FastifyInstance {
    /** As rotas registradas (sem os HEAD automáticos), para a matriz de autorização. */
    rotasDaApi: EntradaDaMatriz[];
  }
  interface FastifyRequest {
    /** Quem faz a requisição (só em rota que não é pública); null nas públicas. */
    autenticacao: Autenticacao | null;
  }
}

export interface OpcoesDoAcesso {
  /** Valor do cookie de sessão → quem é, ou null se não vale. */
  autenticar: Autenticar;
  /** Origens exatas que podem escrever na administração (ORIGENS_DA_ADMIN). */
  origensDaAdmin: readonly string[];
  /** Subchave do segredo para o token anti-CSRF. */
  chaveCsrf: Buffer;
  /** Onde ficam os alertas (CSRF recusado, acesso negado). Sem ele, nada é registrado. */
  seguranca?: LogDeSeguranca;
}

export interface EntradaDaMatriz {
  metodo: HTTPMethods;
  url: string;
}

/** Rotas que não precisam de schema de resposta. Crescer esta lista exige revisão (há teste). */
export const EXCECOES_DO_SCHEMA_DE_RESPOSTA: readonly EntradaDaMatriz[] = [
  // Consulta prévia do CORS (@fastify/cors): responde 204, sem corpo.
  { metodo: "OPTIONS", url: "*" },
];

/** 200, 201, 204… ou a faixa "2xx": só sai o que o schema declara, inclusive no sucesso. */
const RESPOSTA_DE_SUCESSO = /^2(\d\d|xx)$/i;

const ehExcecao = (metodo: string, url: string) =>
  EXCECOES_DO_SCHEMA_DE_RESPOSTA.some((excecao) => excecao.metodo === metodo && excecao.url === url);

/** O papel da pessoa alcança a rota? O administrador alcança tudo; o editor, "logado" e "editor". */
function papelAlcanca(papel: "admin" | "editor", rota: Exclude<Acesso, "publico">): boolean {
  return rota === "logado" || rota === "editor" || papel === "admin";
}

/** As conferências de uma requisição, na ordem da spec (CA3.12). Lança o erro da primeira que falhar. */
async function conferir(
  pedido: FastifyRequest,
  resposta: FastifyReply,
  { autenticar, origensDaAdmin, chaveCsrf }: OpcoesDoAcesso,
) {
  const acesso = pedido.routeOptions.config.acesso;
  if (!acesso) return; // rota que não existe (404): não há o que conferir
  if (acesso === "publico") {
    // Escrita pública (login, logout, esqueci a senha...): só a Origin; não há sessão para amarrar a um token.
    if (ehMetodoDeEscrita(pedido.method)) conferirOrigem(pedido, origensDaAdmin);
    return;
  }

  // O nome é o de NOME_DO_COOKIE (um teste confere); desestruturar com literal evita a leitura por chave variável.
  const { "__Host-sessao": cookie } = pedido.cookies;
  if (!cookie) throw new ErroNaoAutenticado();
  const autenticacao = await autenticar(cookie);
  if (!autenticacao) throw new ErroSessaoExpirada();
  pedido.autenticacao = autenticacao;
  // "Manter conectado": a validade foi renovada agora, então o cookie acompanha (senão o navegador o
  // descartaria 30 dias depois do login, mesmo para quem usa todo dia). Sessão comum é cookie de sessão.
  if (autenticacao.renovacao && autenticacao.sessao.lembrar) {
    void resposta.setCookie(
      NOME_DO_COOKIE,
      cookie,
      opcoesDoCookie({ lembrar: true, expiraEm: autenticacao.renovacao.expiraEm, agora: autenticacao.renovacao.agora }),
    );
  }

  if (!papelAlcanca(autenticacao.usuario.papel, acesso)) throw new ErroSemPermissao();
  if (ehMetodoDeEscrita(pedido.method)) {
    conferirOrigem(pedido, origensDaAdmin);
    conferirCsrfDaSessao(pedido, chaveCsrf, autenticacao.sessao.id);
  }
}

/** Registra as regras. Precisa vir antes de qualquer plugin que crie rotas (ex.: o CORS). */
export function registrarAcesso(app: FastifyInstance, opcoes: OpcoesDoAcesso): void {
  const rotas: EntradaDaMatriz[] = [];
  app.decorate("rotasDaApi", rotas);
  app.decorateRequest("autenticacao", null);

  app.addHook("onRoute", (rota) => {
    const metodos = Array.isArray(rota.method) ? rota.method : [rota.method];
    for (const metodo of metodos) {
      if (ehExcecao(metodo, rota.url)) {
        rota.config = { ...rota.config, acesso: "publico" };
        continue;
      }
      if (!rota.config?.acesso) {
        throw new Error(
          `Rota ${metodo} ${rota.url} sem config.acesso: declare quem pode acessá-la (publico, logado, editor ou admin).`,
        );
      }
      if (!rota.schema?.response) {
        throw new Error(`Rota ${metodo} ${rota.url} sem schema de resposta: declare o que ela devolve.`);
      }
      if (!Object.keys(rota.schema.response).some((status) => RESPOSTA_DE_SUCESSO.test(status))) {
        throw new Error(`Rota ${metodo} ${rota.url} sem resposta de sucesso (2xx) no schema de resposta.`);
      }
      // O HEAD automático repete o GET (mesmo acesso); a matriz confere o GET.
      if (metodo !== "HEAD") rotas.push({ metodo, url: rota.url });
    }
  });

  // As conferências rodam no preParsing: DEPOIS de todos os onRequest (cabeçalhos de segurança,
  // CORS e limite de requisições, que assim valem também para o 401 e o 403) e ANTES de ler o corpo
  // (quem não tem acesso não gasta a leitura). No onRequest, elas cortavam esses plugins (review-gate).
  app.addHook("preParsing", (pedido, resposta, carga, pronto) => {
    conferir(pedido, resposta, opcoes).then(
      () => {
        pronto(null, carga);
      },
      (erro: unknown) => {
        // Só os alertas que merecem rastro: origem ou token CSRF recusados e papel que não alcança a rota.
        // Nunca a Origin, o token nem o cookie.
        const evento =
          erro instanceof ErroCsrfInvalido
            ? "csrf_invalido"
            : erro instanceof ErroSemPermissao
              ? "acesso_negado"
              : null;
        if (evento) {
          opcoes.seguranca?.registrar(evento, {
            ip: pedido.ip,
            requisicaoId: pedido.id,
            usuarioId: pedido.autenticacao?.usuario.id,
          });
        }
        pronto(erro instanceof Error ? erro : new Error("falha ao conferir o acesso"));
      },
    );
  });
}

/** As rotas registradas que não têm entrada na matriz ("MÉTODO /url"). */
export function rotasSemEntrada(app: FastifyInstance, matriz: readonly EntradaDaMatriz[]): string[] {
  return app.rotasDaApi
    .filter((rota) => !matriz.some((entrada) => entrada.metodo === rota.metodo && entrada.url === rota.url))
    .map((rota) => `${rota.metodo} ${rota.url}`);
}

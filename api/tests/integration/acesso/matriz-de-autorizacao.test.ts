// Matriz de autorização com sessões REAIS (spec 002, T014; CA3.10; plano §2): as 20 rotas da fase (e as duas de
// saúde) × os cinco papéis, com o status e o código de erro de cada célula, contra o PostgreSQL real. Cada papel
// entra pelo login de verdade:
// - editor e administrador: sessões vivas;
// - desativado: um Administrador que entrou e depois foi desativado; a linha da sessão CONTINUA no banco (a
//   autenticação exige `situacao = 'ativo'`, e não só a sessão existir);
// - sessão expirada: entrou 9 horas antes e ficou parado (a janela de inatividade é de 8 horas); a linha também
//   continua no banco.
// Todos mandam a Origin certa e o próprio token CSRF: só a sessão (ou o papel) decide. Nas rotas públicas,
// desativado e sessão expirada dão o mesmo que anônimo. O pedido de cada rota passa pelo acesso e cai num desfecho
// que não muda o banco (validação, id que não existe, leitura). Rota nova sem entrada aqui faz o teste falhar.
// À parte: "papel certo, sem token CSRF" (e, nas públicas, sem Origin) em cada rota de escrita.
import type { HTTPMethods, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rotasSemEntrada } from "../../../src/plugins/acesso.js";
import { BASE, ORIGEM, montarAppDeAcesso, type AppDeAcesso, type SessaoDeTeste } from "../../apoio/app-de-acesso.js";
import { AGORA_DE_TESTE } from "../../apoio/fabricas.js";

const HORA = 60 * 60 * 1000;
const NINGUEM = "00000000-0000-4000-8000-000000000000";
const LINK_QUE_NAO_EXISTE = "A".repeat(43);

const PAPEIS = ["anonimo", "editor", "administrador", "desativado", "sessao_expirada"] as const;
type Papel = (typeof PAPEIS)[number];

/** O desfecho de uma célula: o status e, quando há erro, o código. */
interface Desfecho {
  status: number;
  erro?: string;
}

/** Rota pública: todos os papéis recebem o mesmo. */
const PUBLICA = (desfecho: Desfecho): Record<Papel, Desfecho> => ({
  anonimo: desfecho,
  editor: desfecho,
  administrador: desfecho,
  desativado: desfecho,
  sessao_expirada: desfecho,
});

/** Qualquer pessoa logada: sem cookie é `nao_autenticado`; sessão que não vale é `sessao_expirada`. */
const LOGADA = (desfecho: Desfecho): Record<Papel, Desfecho> => ({
  anonimo: { status: 401, erro: "nao_autenticado" },
  editor: desfecho,
  administrador: desfecho,
  desativado: { status: 401, erro: "sessao_expirada" },
  sessao_expirada: { status: 401, erro: "sessao_expirada" },
});

/** Só o Administrador: o Editor recebe 403 `sem_permissao`. */
const DO_ADMINISTRADOR = (desfecho: Desfecho): Record<Papel, Desfecho> => ({
  ...LOGADA(desfecho),
  editor: { status: 403, erro: "sem_permissao" },
});

interface EntradaDaMatriz {
  metodo: HTTPMethods;
  /** O molde da rota, como o Fastify a registrou. */
  url: string;
  /** O endereço usado na chamada (com id e consulta de exemplo). */
  urlDeTeste?: string;
  corpo?: Record<string, unknown>;
  esperado: Record<Papel, Desfecho>;
}

const MATRIZ: EntradaDaMatriz[] = [
  { metodo: "GET", url: "/health/live", esperado: PUBLICA({ status: 200 }) },
  { metodo: "GET", url: "/health/ready", esperado: PUBLICA({ status: 200 }) },
  // Públicas de escrita (só a Origin): o cookie de quem já está logado não muda nada.
  {
    metodo: "POST",
    url: `${BASE}/login`,
    corpo: {},
    esperado: PUBLICA({ status: 400, erro: "validacao" }),
  },
  {
    metodo: "POST",
    url: `${BASE}/esqueci-senha`,
    corpo: { email: "ninguem.na.matriz@exemplo.com" },
    esperado: PUBLICA({ status: 202 }),
  },
  {
    metodo: "POST",
    url: `${BASE}/redefinir-senha`,
    corpo: { token: LINK_QUE_NAO_EXISTE, senha: "Qualquer-Senha-1" },
    esperado: PUBLICA({ status: 400, erro: "link_invalido" }),
  },
  {
    metodo: "POST",
    url: `${BASE}/aceitar-convite`,
    corpo: { token: LINK_QUE_NAO_EXISTE, senha: "Qualquer-Senha-1" },
    esperado: PUBLICA({ status: 400, erro: "link_invalido" }),
  },
  {
    metodo: "POST",
    url: `${BASE}/confirmar-troca-email`,
    corpo: { token: LINK_QUE_NAO_EXISTE },
    esperado: PUBLICA({ status: 400, erro: "link_invalido" }),
  },
  // Minha conta: qualquer papel logado.
  { metodo: "GET", url: `${BASE}/minha-conta`, esperado: LOGADA({ status: 200 }) },
  { metodo: "PUT", url: `${BASE}/minha-conta`, corpo: {}, esperado: LOGADA({ status: 400, erro: "validacao" }) },
  {
    metodo: "PUT",
    url: `${BASE}/minha-conta/senha`,
    corpo: {},
    esperado: LOGADA({ status: 400, erro: "validacao" }),
  },
  { metodo: "GET", url: `${BASE}/minha-conta/sessoes`, esperado: LOGADA({ status: 200 }) },
  // "Sair de todos os outros": cada papel tem uma sessão só, então nada cai.
  { metodo: "DELETE", url: `${BASE}/minha-conta/sessoes`, esperado: LOGADA({ status: 204 }) },
  {
    metodo: "DELETE",
    url: `${BASE}/minha-conta/sessoes/:id`,
    urlDeTeste: `${BASE}/minha-conta/sessoes/${NINGUEM}`,
    esperado: LOGADA({ status: 404, erro: "nao_encontrado" }),
  },
  // Usuários: só o Administrador. Um id que não existe (404) prova que o pedido passou do acesso e da validação.
  { metodo: "GET", url: `${BASE}/usuarios`, esperado: DO_ADMINISTRADOR({ status: 200 }) },
  {
    metodo: "POST",
    url: `${BASE}/usuarios`,
    corpo: {},
    esperado: DO_ADMINISTRADOR({ status: 400, erro: "validacao" }),
  },
  {
    metodo: "PUT",
    url: `${BASE}/usuarios/:id`,
    urlDeTeste: `${BASE}/usuarios/${NINGUEM}`,
    corpo: { nome: "Nome Qualquer" },
    esperado: DO_ADMINISTRADOR({ status: 404, erro: "nao_encontrado" }),
  },
  {
    metodo: "DELETE",
    url: `${BASE}/usuarios/:id`,
    urlDeTeste: `${BASE}/usuarios/${NINGUEM}`,
    corpo: { confirmacao: "EXCLUIR" },
    esperado: DO_ADMINISTRADOR({ status: 404, erro: "nao_encontrado" }),
  },
  ...["reenviar-convite", "desativar", "reativar", "desbloquear"].map((acao): EntradaDaMatriz => ({
    metodo: "POST",
    url: `${BASE}/usuarios/:id/${acao}`,
    urlDeTeste: `${BASE}/usuarios/${NINGUEM}/${acao}`,
    esperado: DO_ADMINISTRADOR({ status: 404, erro: "nao_encontrado" }),
  })),
  // Por último: sair apaga a sessão do cookie, e as linhas acima usam as mesmas sessões. Sair é sempre possível.
  { metodo: "POST", url: `${BASE}/logout`, esperado: PUBLICA({ status: 204 }) },
];

let api: AppDeAcesso;
const sessoes = {} as Record<Exclude<Papel, "anonimo">, SessaoDeTeste>;

beforeAll(async () => {
  api = await montarAppDeAcesso();
  sessoes.editor = await api.entrarComo("editor");
  sessoes.administrador = await api.entrarComo("admin");
  sessoes.desativado = await api.entrarComo("admin");
  await api.banco.administracao.usuario.update({
    where: { id: sessoes.desativado.usuarioId },
    data: { situacao: "desativado" },
  });
  api.relogio.definir(AGORA_DE_TESTE.getTime() - 9 * HORA);
  sessoes.sessao_expirada = await api.entrarComo("admin");
  api.relogio.definir(AGORA_DE_TESTE.getTime());
});
afterAll(() => api.fechar());

const cabecalhosDo = (papel: Papel): Record<string, string> =>
  papel === "anonimo" ? { origin: ORIGEM } : sessoes[papel].cabecalhos;

/** O código de erro da resposta, ou nada (sucesso, ou 204 sem corpo). */
function desfechoDe(resposta: LightMyRequestResponse): Desfecho {
  const corpo: unknown = resposta.body ? resposta.json() : null;
  const erro = (corpo as { erro?: unknown } | null)?.erro;
  return { status: resposta.statusCode, ...(typeof erro === "string" && { erro }) };
}

describe("matriz de autorização com sessões reais (CA3.10)", () => {
  it("as sessões do desativado e da expirada existem de verdade no banco (não é um cookie inventado)", async () => {
    const linhas = await api.banco.administracao.sessao.count({
      where: { usuarioId: { in: [sessoes.desativado.usuarioId, sessoes.sessao_expirada.usuarioId] } },
    });

    expect(linhas).toBe(2);
  });

  it("toda rota registrada na API tem entrada na matriz, e a fase tem 20 rotas", () => {
    expect(rotasSemEntrada(api.app, MATRIZ)).toEqual([]);
    expect(MATRIZ.filter((entrada) => entrada.url.startsWith(BASE))).toHaveLength(20);
  });

  it.each(
    MATRIZ.flatMap((entrada) => PAPEIS.map((papel) => ({ rota: `${entrada.metodo} ${entrada.url}`, entrada, papel }))),
  )("$rota como $papel", async ({ entrada, papel }) => {
    const resposta = await api.app.inject({
      method: entrada.metodo,
      url: entrada.urlDeTeste ?? entrada.url,
      headers: cabecalhosDo(papel),
      ...(entrada.corpo && { payload: entrada.corpo }),
    });

    expect(desfechoDe(resposta)).toEqual(entrada.esperado[papel]);
  });
});

describe("papel certo, sem o token CSRF (CA3.6, CA3.10)", () => {
  let administrador: SessaoDeTeste;
  beforeAll(async () => {
    administrador = await api.entrarComo("admin");
  });

  const ESCRITAS_AUTENTICADAS = MATRIZ.filter(
    (entrada) => entrada.metodo !== "GET" && entrada.esperado.anonimo.status === 401,
  );
  const ESCRITAS_PUBLICAS = MATRIZ.filter(
    (entrada) => entrada.metodo !== "GET" && entrada.esperado.anonimo.status !== 401,
  );

  it("há 11 escritas autenticadas e 6 públicas", () => {
    expect(ESCRITAS_AUTENTICADAS).toHaveLength(11);
    expect(ESCRITAS_PUBLICAS).toHaveLength(6);
  });

  it.each(ESCRITAS_AUTENTICADAS.map((entrada) => ({ rota: `${entrada.metodo} ${entrada.url}`, entrada })))(
    "$rota: Administrador com a Origin certa e sem o token recebe 403 csrf_invalido",
    async ({ entrada }) => {
      const resposta = await api.app.inject({
        method: entrada.metodo,
        url: entrada.urlDeTeste ?? entrada.url,
        headers: { cookie: `__Host-sessao=${administrador.cookie}`, origin: ORIGEM },
        ...(entrada.corpo && { payload: entrada.corpo }),
      });

      expect(desfechoDe(resposta)).toEqual({ status: 403, erro: "csrf_invalido" });
    },
  );

  it.each(ESCRITAS_AUTENTICADAS.map((entrada) => ({ rota: `${entrada.metodo} ${entrada.url}`, entrada })))(
    "$rota: Administrador com o token e sem a Origin recebe 403 csrf_invalido",
    async ({ entrada }) => {
      const resposta = await api.app.inject({
        method: entrada.metodo,
        url: entrada.urlDeTeste ?? entrada.url,
        headers: { cookie: `__Host-sessao=${administrador.cookie}`, "x-csrf-token": administrador.csrfToken },
        ...(entrada.corpo && { payload: entrada.corpo }),
      });

      expect(desfechoDe(resposta)).toEqual({ status: 403, erro: "csrf_invalido" });
    },
  );

  it.each(ESCRITAS_PUBLICAS.map((entrada) => ({ rota: `${entrada.metodo} ${entrada.url}`, entrada })))(
    "$rota (pública): sem a Origin recebe 403 csrf_invalido, mesmo com a sessão e o token",
    async ({ entrada }) => {
      const resposta = await api.app.inject({
        method: entrada.metodo,
        url: entrada.urlDeTeste ?? entrada.url,
        headers: { cookie: `__Host-sessao=${administrador.cookie}`, "x-csrf-token": administrador.csrfToken },
        ...(entrada.corpo && { payload: entrada.corpo }),
      });

      expect(desfechoDe(resposta)).toEqual({ status: 403, erro: "csrf_invalido" });
    },
  );
});

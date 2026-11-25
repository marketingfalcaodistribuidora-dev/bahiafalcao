// Matriz de autorização (spec 000, T010; CA5.5; prompt §4.2): TODAS as rotas da API × todos os
// papéis, com o status esperado. Rota nova sem entrada na matriz faz este teste falhar.
// Desde a Fase 1 a API sobe COM o acesso ligado (login e logout), e cada papel chega com a sessão que
// o autenticador falso lhe dá: editor e administrador têm sessão; "desativado" e "sessão expirada" mandam
// um cookie que não vale (para o autenticador, é a mesma coisa). Rota nova sem entrada aqui falha o teste.
// A matriz das 20 rotas da fase (com CSRF e papéis em cada uma) é completada na T014.
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import type { Autenticacao } from "../../../src/modules/auth/autenticacao.js";
import { FilaDeHash } from "../../../src/modules/auth/fila-de-hash.js";
import { EmailDeMemoria } from "../../../src/modules/email/memoria.js";
import { rotasSemEntrada, type EntradaDaMatriz } from "../../../src/plugins/acesso.js";
import { appDeTeste, configuracaoDeTeste } from "./apoio-app.js";

const ORIGEM = "https://admin.exemplo.com.br";
const relogio = { agora: () => 0 };
const sessaoDe = (papel: "admin" | "editor"): Autenticacao => ({
  sessao: { id: `s-${papel}`, lembrar: false, expiraEm: new Date(1), limiteEm: new Date(2) },
  usuario: { id: `u-${papel}`, nome: "Ana", email: "ana@exemplo.com", papel },
});

const PAPEIS = ["anonimo", "editor", "administrador", "desativado", "sessao_expirada"] as const;
type Papel = (typeof PAPEIS)[number];

/** Status esperado de cada rota para cada papel. Toda rota registrada precisa estar aqui. */
const TODOS_200: Record<Papel, number> = {
  anonimo: 200,
  editor: 200,
  administrador: 200,
  desativado: 200,
  sessao_expirada: 200,
};

const TODOS = (status: number): Record<Papel, number> => ({
  anonimo: status,
  editor: status,
  administrador: status,
  desativado: status,
  sessao_expirada: status,
});

interface EntradaComEsperado extends EntradaDaMatriz {
  esperado: Record<Papel, number>;
  /** Cabeçalhos da rota (além do cookie do papel). */
  cabecalhos?: Record<string, string>;
  corpo?: Record<string, unknown>;
}

const MATRIZ: EntradaComEsperado[] = [
  // Saúde (T011): públicas, para o monitor e o proxy.
  { metodo: "GET", url: "/health/live", esperado: TODOS_200 },
  { metodo: "GET", url: "/health/ready", esperado: TODOS_200 },
  // Login (T009): pública de escrita; com a Origin certa e o corpo vazio, a validação responde 400 a todos
  // (o cookie de sessão de quem já está logado não muda nada: entrar de novo é permitido).
  {
    metodo: "POST",
    url: "/api/admin/login",
    esperado: TODOS(400),
    cabecalhos: { origin: ORIGEM },
    corpo: {},
  },
  // Aceitar convite, esqueci a senha e redefinir (T010): públicas de escrita; com a Origin certa e o corpo
  // vazio, a validação responde 400 a todos os papéis.
  {
    metodo: "POST",
    url: "/api/admin/aceitar-convite",
    esperado: TODOS(400),
    cabecalhos: { origin: ORIGEM },
    corpo: {},
  },
  {
    metodo: "POST",
    url: "/api/admin/redefinir-senha",
    esperado: TODOS(400),
    cabecalhos: { origin: ORIGEM },
    corpo: {},
  },
  { metodo: "POST", url: "/api/admin/esqueci-senha", esperado: TODOS(400), cabecalhos: { origin: ORIGEM }, corpo: {} },
  // Logout (T009): pública (só Origin); sair é sempre possível.
  { metodo: "POST", url: "/api/admin/logout", esperado: TODOS(204), cabecalhos: { origin: ORIGEM } },
];

/** O cookie de cada papel. O autenticador falso só reconhece o do editor e o do administrador. */
const CABECALHOS_DO_PAPEL: Record<Papel, Record<string, string>> = {
  anonimo: {},
  editor: { cookie: "__Host-sessao=token-editor" },
  administrador: { cookie: "__Host-sessao=token-admin" },
  desativado: { cookie: "__Host-sessao=token-de-quem-foi-desativado" },
  sessao_expirada: { cookie: "__Host-sessao=token-vencido" },
};

let app: FastifyInstance;

beforeAll(async () => {
  ({ app } = await appDeTeste(
    { acesso: { ...configuracaoDeTeste().acesso, origensDaAdmin: [ORIGEM] } },
    {
      autenticar: (token) =>
        Promise.resolve(
          token === "token-editor" ? sessaoDe("editor") : token === "token-admin" ? sessaoDe("admin") : null,
        ),
      // As peças só precisam existir: as rotas da matriz nem chegam ao banco nem ao e-mail.
      acesso: {
        banco: {} as never,
        email: new EmailDeMemoria(),
        filaDeHash: new FilaDeHash({ concorrencia: 1, hashesPorSegundo: 10, relogio }),
        hashFalso: "hash-falso",
      },
    },
  ));
  await app.ready();
});
afterAll(() => app.close());

describe("matriz de autorização", () => {
  it("toda rota registrada na API tem entrada na matriz", () => {
    expect(rotasSemEntrada(app, MATRIZ)).toEqual([]);
  });

  it.each(
    MATRIZ.flatMap((entrada) => PAPEIS.map((papel) => ({ rota: `${entrada.metodo} ${entrada.url}`, entrada, papel }))),
  )("$rota como $papel", async ({ entrada, papel }) => {
    const resposta = await app.inject({
      method: entrada.metodo,
      url: entrada.url,
      headers: { ...CABECALHOS_DO_PAPEL[papel], ...entrada.cabecalhos },
      ...(entrada.corpo && { payload: entrada.corpo }),
    });

    expect(resposta.statusCode).toBe(entrada.esperado[papel]);
  });
});

describe("rotasSemEntrada", () => {
  it("aponta a rota que alguém registrou e esqueceu de pôr na matriz", async () => {
    const { app: outra } = await appDeTeste();
    outra.get("/rota-nova", { config: { acesso: "publico" }, schema: { response: { 200: z.object({}) } } }, () => ({}));
    await outra.ready();

    expect(rotasSemEntrada(outra, MATRIZ)).toEqual(["GET /rota-nova"]);
    await outra.close();
  });
});

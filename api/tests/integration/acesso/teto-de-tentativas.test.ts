// O teto de `tentativa_desconhecida` pelo HTTP (spec 002, T015; plano §1; CA7.3): o login conta as tentativas novas
// de e-mail desconhecido; na milésima o teto é conferido, sem a resposta esperar; o 503 da porta não conta; e
// acima do teto a tentativa nova continua criando linha. O hash falso é barato (o teste faz mil logins).
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { gerarHash } from "../../../src/modules/auth/senha.js";
import { BASE, montarAppDeAcesso, ORIGEM, type AppDeAcesso } from "../../apoio/app-de-acesso.js";
import { AGORA_DE_TESTE } from "../../apoio/fabricas.js";

const ALERTA = "tentativas_desconhecidas_acima_do_limite";
const HORA = 60 * 60 * 1000;
/** Com o relógio da API parado, o balde de hashes dá para exatamente este número de logins. */
const HASHES_POR_SEGUNDO = 10;

let api: AppDeAcesso;
let direto: pg.Client;

beforeAll(async () => {
  api = await montarAppDeAcesso({
    acesso: { limiteAcessoPorIp: 100_000 },
    hashesPorSegundo: HASHES_POR_SEGUNDO,
    hashFalso: await gerarHash("ninguem-sabe-1", { memoria: 8, passes: 1, paralelismo: 1 }),
  });
  direto = new pg.Client({ connectionString: api.urlDoBanco });
  await direto.connect();
});
afterAll(async () => {
  await direto.end();
  await api.fechar();
});

const entrar = async (email: string) => {
  const resposta = await api.chamar({
    method: "POST",
    url: `${BASE}/login`,
    headers: { origin: ORIGEM },
    payload: { email, senha: "Senha-Errada-1" },
  });
  return resposta.statusCode;
};
/** `quantos` logins de e-mails novos, um por vez; antes de cada um o relógio anda o bastante para uma ficha. */
async function entrarComEmailsNovos(prefixo: string, quantos: number): Promise<number[]> {
  const codigos: number[] = [];
  for (let i = 0; i < quantos; i++) {
    api.relogio.definir(api.relogio.agora() + 200);
    codigos.push(await entrar(`${prefixo}${String(i)}@exemplo.com`));
  }
  return codigos;
}
const semear = (prefixo: string, quantas: number, quando: Date) =>
  direto.query(
    `INSERT INTO tentativa_desconhecida (chave, falhas, primeira_falha_em)
     SELECT $1 || n, 1, $2::timestamptz FROM generate_series(1, $3::int) n`,
    [prefixo, quando, quantas],
  );
const contar = async (prefixo: string) => {
  const { rows } = await direto.query<{ total: number }>(
    "SELECT count(*)::int AS total FROM tentativa_desconhecida WHERE chave LIKE $1 || '%'",
    [prefixo],
  );
  return rows[0]?.total;
};
const alertas = () =>
  api
    .log()
    .split("\n")
    .filter((linha) => linha.includes(ALERTA));

it("depois de uma rajada de 503, a milésima tentativa nova confere o teto sem a resposta esperar, e a linha nova nasce", async () => {
  await semear("recente-", 200_001, AGORA_DE_TESTE);
  await direto.query("ANALYZE tentativa_desconhecida");

  // A rajada: 10 cabem no balde e contam; os outros 40 recebem 503 e não contam nem deixam linha.
  const rajada = await Promise.all(Array.from({ length: 50 }, (_, i) => entrar(`rajada${String(i)}@exemplo.com`)));
  expect(rajada.filter((codigo) => codigo === 401)).toHaveLength(10);
  expect(rajada.filter((codigo) => codigo === 503)).toHaveLength(40);
  expect(await contar("")).toBe(200_011);

  // Até a 999ª, nenhum alerta (`limpar` espera a vez: uma conferência que houvesse já teria terminado).
  expect(new Set(await entrarComEmailsNovos("novo", 989))).toEqual(new Set([401]));
  await api.app.limpeza.limpar();
  expect(alertas()).toEqual([]);

  // Uma limpeza presa numa trava segura a vez: a conferência da milésima espera, o login não.
  await direto.query("BEGIN");
  await direto.query("LOCK TABLE sessao IN ACCESS EXCLUSIVE MODE");
  const presa = api.app.limpeza.limpar();
  await vi.waitFor(async () => {
    const { rows } = await direto.query("SELECT 1 FROM pg_locks WHERE NOT granted");
    expect(rows).toHaveLength(1);
  });
  await api.banco.administracao.$executeRaw`
    INSERT INTO tentativa_desconhecida (chave, falhas, primeira_falha_em)
    SELECT 'vencida-' || n, 1, ${new Date(AGORA_DE_TESTE.getTime() - HORA)}::timestamptz FROM generate_series(1, 100) n`;
  expect(await entrarComEmailsNovos("milesimo", 1)).toEqual([401]);
  expect(alertas()).toEqual([]);
  await direto.query("COMMIT");
  await presa;

  // Solta a vez: alerta uma vez e as vencidas somem; as recentes ficam.
  await vi.waitFor(async () => {
    expect(await contar("vencida-")).toBe(0);
  });
  expect(alertas()).toHaveLength(1);
  expect(JSON.parse(alertas()[0] ?? "{}")).toMatchObject({ canal: "seguranca", level: 40, evento: ALERTA });
  expect(await contar("recente-")).toBe(200_001);

  // Acima do teto, a tentativa nova continua criando linha e respondendo igual.
  const antes = await contar("");
  expect(await entrarComEmailsNovos("depois", 1)).toEqual([401]);
  expect(await contar("")).toBe((antes ?? 0) + 1);
}, 120_000);

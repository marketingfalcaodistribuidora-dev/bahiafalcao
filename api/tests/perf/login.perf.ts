// Login sob carga (spec 002, §5 e T016; review-gate A e B), com a API compilada noutro processo e 1, 2 ou todas as
// CPUs (PERF_CPUS), teto padrão de 10 hashes por segundo e UV_THREADPOOL_SIZE=8:
// - 5 logins simultâneos (levas de 5 a cada 600 ms, abaixo do teto): p95 < 800 ms e atraso do laço (p99) < 50 ms;
// - rajada de 50 logins simultâneos: os que passam do teto recebem 503 em < 100 ms, e nenhum comando SQL por 503
//   (contado no pg_stat_statements) nem linha nova em `tentativa_desconhecida`;
// - 50 logins por segundo em fluxo contínuo: a rota pública (sem e com banco) mantém p95 < 300 ms, e o tempo do 503;
// - 20 logins legítimos simultâneos: quantos entram e quantos recebem 503.
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { gerarHash } from "../../src/modules/auth/senha.js";
import {
  ORIGEM,
  ambienteDaMedicao,
  fixarCpusDoMedidor,
  subirApi,
  type ApiEmProcesso,
} from "./apoio/api-em-processo.js";
import {
  criarAgente,
  fluxo,
  medirPorTempo,
  rajada,
  resumirRespostas,
  type Pedido,
  type Resposta,
} from "./apoio/medidor.js";
import { subirPostgresDeMedicao, type PostgresDeMedicao } from "./apoio/postgres-de-medicao.js";
import { AQUECIMENTO_MS, DURACAO_MS, RODADAS, ambiente, compilarApi, gravar } from "./apoio/registro.js";
import {
  SENHA_DA_MEDICAO,
  analisar,
  lerEstatisticas,
  lerHot,
  semearPessoas,
  zerarEstatisticas,
  type Pessoa,
} from "./apoio/semear.js";

let postgres: PostgresDeMedicao;
let cliente: pg.Client;
let api: ApiEmProcesso;
let apiNoAr = false;
let pessoas: Pessoa[];
const rodadas: Record<string, unknown>[] = [];

const esperar = (ms: number) => new Promise((pronto) => setTimeout(pronto, ms));
/** O teto de hashes (balde de 10 fichas) volta cheio depois de 1 s parado; 2 s dão folga. */
const reporTeto = () => esperar(2_000);

const login = (email: string, senha = SENHA_DA_MEDICAO): Pedido => ({
  metodo: "POST",
  caminho: "/api/admin/login",
  cabecalhos: { origin: ORIGEM },
  corpo: { email, senha },
});

let proximaPessoa = 0;
/** Pessoas diferentes a cada login (o login certo zera o contador; duas ao mesmo tempo não disputam a linha). */
const pessoaDaVez = () => pessoas[proximaPessoa++ % pessoas.length]?.email ?? "";

async function contarTentativas(): Promise<number> {
  return Number((await cliente.query<{ n: string }>("SELECT count(*) AS n FROM tentativa_desconhecida")).rows[0]?.n);
}

const chamadas = (comandos: { consulta: string; chamadas: number }[], trecho: string) =>
  comandos.filter((comando) => comando.consulta.includes(trecho)).reduce((soma, comando) => soma + comando.chamadas, 0);

beforeAll(async () => {
  fixarCpusDoMedidor();
  compilarApi();
  postgres = await subirPostgresDeMedicao();
  cliente = new pg.Client({ connectionString: postgres.url });
  await cliente.connect();
  pessoas = await semearPessoas(cliente, {
    quantidade: 100,
    administradores: 5,
    senhaHash: await gerarHash(SENHA_DA_MEDICAO),
  });
  await analisar(cliente);
  api = await subirApi(ambienteDaMedicao(postgres.url));
  apiNoAr = true;
}, 300_000);

afterAll(async () => {
  if (apiNoAr) {
    // Atualizações HOT de `usuario` (o login grava último acesso e contagem de erros): as estatísticas de tabela chegam
    // com até ~10 s de atraso.
    await new Promise((pronto) => setTimeout(pronto, 12_000));
    gravar("login", {
      ambiente: ambiente(postgres.versao),
      postgres: postgres.configuracoes,
      api: { paralelismoReal: api.paralelismoReal, paralelismoUsado: api.paralelismoUsado, threads: api.threads },
      rodadas,
      hotDoUsuario: await lerHot(cliente, "usuario"),
    });
    await api.parar();
  }
  await cliente.end();
  await postgres.parar();
});

async function cincoSimultaneos() {
  const agente = criarAgente(5);
  const respostas: Resposta[] = [];
  api.zerar();
  const inicio = performance.now();
  for (let leva = 0; performance.now() - inicio < DURACAO_MS; leva++) {
    respostas.push(
      ...(await rajada(
        api.endereco,
        Array.from({ length: 5 }, () => login(pessoaDaVez())),
        agente,
      )),
    );
    await esperar(Math.max(0, inicio + (leva + 1) * 600 - performance.now()));
  }
  agente.destroy();
  return { ...resumirRespostas(respostas), servidor: await api.relatorio() };
}

async function rajadaDe50(desconhecidos: boolean, rodada: number) {
  await reporTeto();
  await zerarEstatisticas(cliente);
  const linhasAntes = await contarTentativas();
  const respostas = await rajada(
    api.endereco,
    Array.from({ length: 50 }, (_, i) =>
      desconhecidos
        ? login(`ninguem-${String(rodada)}-${String(i)}@exemplo.com`, "Senha-Errada-1")
        : login(pessoaDaVez()),
    ),
  );
  // O que a API faz depois da resposta (atividade, avisos) termina em menos de 1 s.
  await esperar(1_000);
  const comandos = await lerEstatisticas(cliente);
  const naoBarrados = respostas.filter((resposta) => resposta.status !== 503).length;
  return {
    porStatus: resumirRespostas(respostas).porStatus,
    tempoDo503: resumirRespostas(respostas, 503),
    tempoDosOutros: resumirRespostas(
      respostas.filter((resposta) => resposta.status !== 503),
      undefined,
    ),
    naoBarrados,
    leiturasDoEmail: chamadas(comandos, 'FROM "public"."usuario" WHERE ("public"."usuario"."email"'),
    insercoesDeTentativa: chamadas(comandos, "INSERT INTO tentativa_desconhecida"),
    linhasNovasDeTentativa: (await contarTentativas()) - linhasAntes,
    comandos,
  };
}

async function fluxoDe50PorSegundo(caminho: string, rodada: number) {
  await reporTeto();
  api.zerar();
  const [respostasDoLogin, publica] = await Promise.all([
    fluxo({
      endereco: api.endereco,
      porSegundo: 50,
      intervaloMs: 100,
      duracaoMs: DURACAO_MS + AQUECIMENTO_MS,
      pedido: (vez) => login(`fluxo-${String(rodada)}-${String(vez)}@exemplo.com`, "Senha-Errada-1"),
    }),
    medirPorTempo({
      endereco: api.endereco,
      conexoes: 20,
      aquecimentoMs: AQUECIMENTO_MS,
      duracaoMs: DURACAO_MS,
      pedido: () => ({ metodo: "GET", caminho }),
    }),
  ]);
  return {
    caminho,
    publica,
    login: {
      porStatus: resumirRespostas(respostasDoLogin).porStatus,
      tempoDo503: resumirRespostas(respostasDoLogin, 503),
    },
    servidor: await api.relatorio(),
  };
}

describe("login sob carga", () => {
  for (let rodada = 1; rodada <= RODADAS; rodada++) {
    it(`rodada ${String(rodada)}`, async () => {
      const cinco = await cincoSimultaneos();
      const rajadaReal = await rajadaDe50(false, rodada);
      const rajadaDesconhecida = await rajadaDe50(true, rodada);
      const fluxoSemBanco = await fluxoDe50PorSegundo("/perf/publica", rodada);
      const fluxoComBanco = await fluxoDe50PorSegundo("/perf/publica-banco", rodada);
      await reporTeto();
      const vinte = await rajada(
        api.endereco,
        Array.from({ length: 20 }, () => login(pessoaDaVez())),
      );
      const legitimos = {
        porStatus: resumirRespostas(vinte).porStatus,
        tempoDos200: resumirRespostas(vinte, 200),
        tempoDo503: resumirRespostas(vinte, 503),
      };
      rodadas.push({ rodada, cinco, rajadaReal, rajadaDesconhecida, fluxoSemBanco, fluxoComBanco, legitimos });

      expect.soft(cinco.p95, "5 logins simultâneos: p95 < 800 ms").toBeLessThan(800);
      expect.soft(cinco.servidor.laco.p99, "atraso do laço p99 < 50 ms com 5 logins").toBeLessThan(50);
      expect.soft(rajadaReal.tempoDo503.p95, "503 da rajada em < 100 ms (p95)").toBeLessThan(100);
      expect
        .soft(rajadaDesconhecida.leiturasDoEmail, "nenhum comando SQL por 503")
        .toBe(rajadaDesconhecida.naoBarrados);
      expect
        .soft(rajadaDesconhecida.linhasNovasDeTentativa, "nenhuma linha por 503")
        .toBe(rajadaDesconhecida.porStatus["401"] ?? 0);
      expect.soft(fluxoSemBanco.publica.p95, "rota pública p95 < 300 ms durante 50 logins/s").toBeLessThan(300);
      expect.soft(fluxoComBanco.publica.p95, "rota pública com banco p95 < 300 ms").toBeLessThan(300);
    }, 300_000);
  }
});

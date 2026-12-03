// Disputa de travas e e-mail lento na gestão de usuários (spec 002, T016; review-gate C), com 1, 2 ou todas as CPUs
// (PERF_CPUS):
// - desativar e excluir disputando a trava dos administradores com as 5 conexões da administração ocupadas: a resposta
//   é 503, nunca 500 (uma transação da medição segura a trava de transação dos administradores);
// - POST /usuarios (convidar) com o e-mail rápido, lento (2 s) e fora do ar (passa do limite de 5 s do adaptador):
//   p95 do convite e de uma leitura da administração ao mesmo tempo (o e-mail sai depois da transação, sem conexão).
import http from "node:http";
import type { AddressInfo } from "node:net";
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
import { criarAgente, enviar, rajada, resumirRespostas, type Pedido, type Resposta } from "./apoio/medidor.js";
import { subirPostgresDeMedicao, type PostgresDeMedicao } from "./apoio/postgres-de-medicao.js";
import { RODADAS, ambiente, compilarApi, gravar } from "./apoio/registro.js";
import { SENHA_DA_MEDICAO, analisar, semearPessoas, type Pessoa } from "./apoio/semear.js";

let postgres: PostgresDeMedicao;
let cliente: pg.Client;
let api: ApiEmProcesso;
let apiNoAr = false;
let pessoas: Pessoa[];
let atrasoDoEmailMs = 0;
let servidorDeEmail: http.Server;
const sessoes: Record<string, string>[] = [];
const resultados: Record<string, unknown>[] = [];

beforeAll(async () => {
  fixarCpusDoMedidor();
  compilarApi();
  postgres = await subirPostgresDeMedicao();
  cliente = new pg.Client({ connectionString: postgres.url });
  await cliente.connect();
  pessoas = await semearPessoas(cliente, {
    quantidade: 100,
    administradores: 6,
    senhaHash: await gerarHash(SENHA_DA_MEDICAO),
  });
  await analisar(cliente);
  // Um "Mailpit" falso que responde depois de `atrasoDoEmailMs`.
  servidorDeEmail = http.createServer((pedido, resposta) => {
    pedido.resume();
    setTimeout(() => {
      resposta.writeHead(200, { "content-type": "application/json" }).end('{"ID":"medicao"}');
    }, atrasoDoEmailMs);
  });
  await new Promise<void>((pronto) => servidorDeEmail.listen(0, "127.0.0.1", pronto));
  const porta = (servidorDeEmail.address() as AddressInfo).port;
  api = await subirApi(
    ambienteDaMedicao(postgres.url, {
      MAILPIT_URL: `http://127.0.0.1:${String(porta)}`,
      LIMITE_EMAILS_POR_HORA: "200",
    }),
  );
  apiNoAr = true;
  const agente = criarAgente(1);
  for (const admin of pessoas.slice(0, 6)) {
    const resposta = await enviar(api.endereco, agente, {
      metodo: "POST",
      caminho: "/api/admin/login",
      cabecalhos: { origin: ORIGEM },
      corpo: { email: admin.email, senha: SENHA_DA_MEDICAO },
    });
    const cookie = /__Host-sessao=([^;]*)/.exec(String(resposta.cabecalhos["set-cookie"]))?.[1] ?? "";
    const { csrfToken } = JSON.parse(resposta.corpo) as { csrfToken: string };
    sessoes.push({ cookie: `__Host-sessao=${cookie}`, origin: ORIGEM, "x-csrf-token": csrfToken });
  }
  agente.destroy();
}, 300_000);

afterAll(async () => {
  if (apiNoAr) {
    gravar("travas", { ambiente: ambiente(postgres.versao), resultados });
    await api.parar();
  }
  servidorDeEmail.close();
  await cliente.end();
  await postgres.parar();
});

const comoAdmin = (indice: number, pedido: Omit<Pedido, "cabecalhos">): Pedido => ({
  ...pedido,
  cabecalhos: sessoes[indice] ?? {},
});

describe("travas e e-mail lento", () => {
  for (let rodada = 1; rodada <= RODADAS; rodada++) {
    it(`desativar e excluir com a trava presa e as 5 conexões ocupadas (rodada ${String(rodada)})`, async () => {
      await cliente.query("BEGIN");
      await cliente.query("SELECT pg_advisory_xact_lock(1, 0)");
      const alvos = pessoas.slice(10 + rodada * 10, 20 + rodada * 10).map((pessoa) => pessoa.id);
      // 5 desativações ocupam as 5 conexões, presas na trava; depois, uma desativação e uma exclusão a mais.
      const primeiras = rajada(
        api.endereco,
        alvos
          .slice(0, 5)
          .map((id, i) => comoAdmin(i, { metodo: "POST", caminho: `/api/admin/usuarios/${id}/desativar` })),
      );
      await new Promise((pronto) => setTimeout(pronto, 300));
      const depois = rajada(api.endereco, [
        comoAdmin(5, { metodo: "POST", caminho: `/api/admin/usuarios/${alvos[5] ?? ""}/desativar` }),
        comoAdmin(5, {
          metodo: "DELETE",
          caminho: `/api/admin/usuarios/${alvos[6] ?? ""}`,
          corpo: { confirmacao: "EXCLUIR" },
        }),
      ]);
      const respostas = [...(await primeiras), ...(await depois)];
      await cliente.query("COMMIT");
      resultados.push({
        cenario: "trava presa",
        rodada,
        status: respostas.map((resposta) => resposta.status),
        erros: respostas.map((resposta) => (JSON.parse(resposta.corpo) as { erro?: string }).erro),
        ms: respostas.map((resposta) => Math.round(resposta.ms)),
      });
      expect.soft(respostas.filter((resposta) => resposta.status >= 500 && resposta.status !== 503)).toEqual([]);
    }, 120_000);
  }

  for (const atraso of [0, 2_000, 6_000]) {
    it(`convidar com o e-mail respondendo em ${String(atraso)} ms`, async () => {
      atrasoDoEmailMs = atraso;
      for (let rodada = 1; rodada <= RODADAS; rodada++) {
        const agente = criarAgente(6);
        const convites: Resposta[] = [];
        const leituras: Resposta[] = [];
        const estado = { terminou: false };
        const leitor = (async () => {
          while (!estado.terminou) {
            leituras.push(
              await enviar(api.endereco, agente, comoAdmin(5, { metodo: "GET", caminho: "/api/admin/usuarios" })),
            );
          }
        })();
        await Promise.all(
          [0, 1, 2, 3, 4].map(async (admin) => {
            for (let vez = 0; vez < 10; vez++) {
              convites.push(
                await enviar(
                  api.endereco,
                  agente,
                  comoAdmin(admin, {
                    metodo: "POST",
                    caminho: "/api/admin/usuarios",
                    corpo: {
                      nome: "Pessoa Convidada",
                      email: `convite-${String(atraso)}-${String(rodada)}-${String(admin)}-${String(vez)}@exemplo.com`,
                      papel: "editor",
                    },
                  }),
                ),
              );
            }
          }),
        );
        estado.terminou = true;
        await leitor;
        agente.destroy();
        resultados.push({
          cenario: "convidar",
          atrasoDoEmailMs: atraso,
          rodada,
          convites: resumirRespostas(convites),
          emailEnviado: convites.filter(
            (r) => (JSON.parse(r.corpo) as { convite?: { emailEnviado: boolean } }).convite?.emailEnviado,
          ).length,
          leituras: resumirRespostas(leituras),
        });
      }
    }, 600_000);
  }
});

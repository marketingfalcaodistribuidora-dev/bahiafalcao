// Medidor de carga sem dependência nova (spec 000, plano §7, decisão D20; usado pela primeira vez na spec 002,
// T016). Sockets reais com `http.Agent` (keep-alive, N conexões), laço fechado por conexão, aquecimento e depois
// duração fixa, e o histograma do próprio Node (`perf_hooks.createHistogram`, em microssegundos) para p50, p95 e p99.
// Roda no processo do Vitest; a API roda noutro processo (processo-da-api.ts), compilada.
import http from "node:http";
import { createHistogram, type RecordableHistogram } from "node:perf_hooks";

export interface Pedido {
  metodo: "GET" | "POST" | "PUT" | "DELETE";
  caminho: string;
  cabecalhos?: Record<string, string>;
  corpo?: unknown;
}

export interface Resposta {
  status: number;
  ms: number;
  cabecalhos: http.IncomingHttpHeaders;
  corpo: string;
}

export interface Resumo {
  pedidos: number;
  porStatus: Record<string, number>;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  /** Pedidos por segundo na parte medida. */
  vazao: number;
}

const ms = (micros: number) => Math.round(micros) / 1000;

export function resumir(histograma: RecordableHistogram, porStatus: Record<string, number>, duracaoMs: number): Resumo {
  const pedidos = histograma.count;
  return {
    pedidos,
    porStatus,
    p50: ms(histograma.percentile(50)),
    p95: ms(histograma.percentile(95)),
    p99: ms(histograma.percentile(99)),
    max: ms(histograma.max),
    vazao: Math.round((pedidos / duracaoMs) * 1000 * 10) / 10,
  };
}

/** Um pedido HTTP pelo agente (keep-alive). Resolve sempre, com o status e o tempo de ponta a ponta. */
export function enviar(endereco: URL, agente: http.Agent, pedido: Pedido): Promise<Resposta> {
  const corpo = pedido.corpo === undefined ? undefined : JSON.stringify(pedido.corpo);
  return new Promise((pronto, falhou) => {
    const inicio = process.hrtime.bigint();
    const requisicao = http.request(
      {
        agent: agente,
        host: endereco.hostname,
        port: endereco.port,
        method: pedido.metodo,
        path: pedido.caminho,
        headers: {
          ...(corpo !== undefined && {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(corpo),
          }),
          ...pedido.cabecalhos,
        },
      },
      (resposta) => {
        const pedacos: Buffer[] = [];
        resposta.on("data", (pedaco: Buffer) => pedacos.push(pedaco));
        resposta.on("end", () => {
          pronto({
            status: resposta.statusCode ?? 0,
            ms: Number(process.hrtime.bigint() - inicio) / 1e6,
            cabecalhos: resposta.headers,
            corpo: Buffer.concat(pedacos).toString("utf8"),
          });
        });
      },
    );
    requisicao.on("error", falhou);
    if (corpo !== undefined) requisicao.write(corpo);
    requisicao.end();
  });
}

export function criarAgente(conexoes: number): http.Agent {
  return new http.Agent({ keepAlive: true, maxSockets: conexoes, maxFreeSockets: conexoes });
}

/**
 * Carga em laço fechado: `conexoes` "usuários", cada um manda o próximo pedido quando o anterior volta. Aquece por
 * `aquecimentoMs` (sem contar) e mede por `duracaoMs`. Com `exigir2xx`, qualquer resposta fora de 2xx aborta.
 */
export async function medirPorTempo({
  endereco,
  conexoes,
  aquecimentoMs,
  duracaoMs,
  pedido,
  exigir2xx = true,
}: {
  endereco: URL;
  conexoes: number;
  aquecimentoMs: number;
  duracaoMs: number;
  pedido: (conexao: number, vez: number) => Pedido;
  exigir2xx?: boolean;
}): Promise<Resumo> {
  const agente = criarAgente(conexoes);
  const histograma = createHistogram();
  const porStatus: Record<string, number> = {};
  const inicio = performance.now();
  const fimDoAquecimento = inicio + aquecimentoMs;
  const fim = fimDoAquecimento + duracaoMs;
  let erro: Error | undefined;

  async function usuario(conexao: number): Promise<void> {
    let vez = 0;
    while (!erro && performance.now() < fim) {
      const resposta = await enviar(endereco, agente, pedido(conexao, vez++));
      if (exigir2xx && (resposta.status < 200 || resposta.status > 299)) {
        erro = new Error(`resposta ${String(resposta.status)} durante a medição: ${resposta.corpo.slice(0, 200)}`);
        return;
      }
      if (performance.now() < fimDoAquecimento) continue;
      histograma.record(Math.max(1, Math.round(resposta.ms * 1000)));
      porStatus[resposta.status] = (porStatus[resposta.status] ?? 0) + 1;
    }
  }

  await Promise.all(Array.from({ length: conexoes }, (_, conexao) => usuario(conexao)));
  agente.destroy();
  if (erro) throw erro;
  return resumir(histograma, porStatus, duracaoMs);
}

/**
 * Todos os pedidos saem juntos, cada um na sua conexão; devolve cada resposta. Com `agente`, reaproveita as conexões
 * dele (keep-alive); sem, abre conexões novas e as fecha no fim.
 */
export async function rajada(endereco: URL, pedidos: Pedido[], agente?: http.Agent): Promise<Resposta[]> {
  const proprio = agente ?? criarAgente(pedidos.length);
  try {
    return await Promise.all(pedidos.map((pedido) => enviar(endereco, proprio, pedido)));
  } finally {
    if (!agente) proprio.destroy();
  }
}

/** Resume uma lista de respostas (rajada ou fluxo), separando por status. */
export function resumirRespostas(respostas: Resposta[], status?: number): Resumo {
  const histograma = createHistogram();
  const porStatus: Record<string, number> = {};
  for (const resposta of respostas) {
    porStatus[resposta.status] = (porStatus[resposta.status] ?? 0) + 1;
    if (status === undefined || resposta.status === status)
      histograma.record(Math.max(1, Math.round(resposta.ms * 1000)));
  }
  return resumir(histograma, porStatus, 1000);
}

/**
 * Fluxo aberto: `porSegundo` pedidos por segundo, em levas a cada `intervaloMs`, sem esperar as respostas para
 * mandar a próxima leva (é o que um ataque faz). Devolve todas as respostas.
 */
export async function fluxo({
  endereco,
  porSegundo,
  intervaloMs,
  duracaoMs,
  pedido,
}: {
  endereco: URL;
  porSegundo: number;
  intervaloMs: number;
  duracaoMs: number;
  pedido: (vez: number) => Pedido;
}): Promise<Resposta[]> {
  const porLeva = Math.max(1, Math.round((porSegundo * intervaloMs) / 1000));
  const agente = criarAgente(porSegundo * 4);
  const promessas: Promise<Resposta>[] = [];
  const inicio = performance.now();
  let vez = 0;
  for (let leva = 0; performance.now() - inicio < duracaoMs; leva++) {
    for (let i = 0; i < porLeva; i++) promessas.push(enviar(endereco, agente, pedido(vez++)));
    const proxima = inicio + (leva + 1) * intervaloMs;
    await new Promise((pronto) => setTimeout(pronto, Math.max(0, proxima - performance.now())));
  }
  const respostas = await Promise.all(promessas);
  agente.destroy();
  return respostas;
}

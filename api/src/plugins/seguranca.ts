// Segurança das respostas (spec 000, T009; CA4.1–CA4.3; RN6).
// - helmet: HSTS (2 anos, subdomínios), nosniff e CSP fechada para JSON
//   (default-src 'none'; frame-ancestors 'none'). O /docs terá a própria CSP (Fase 4).
// - Cache-Control: no-store por padrão; as rotas públicas da Fase 4 declaram o próprio cache.
// - CORS: só as origens exatas da configuração, com credenciais; nunca "*". Sem lista, sem CORS.
// - Limite de requisições por IP (request.ip, que respeita TRUST_PROXY), também nas rotas que
//   não existem. LIMITE_IGNORAR_IPS (só fora de produção) serve à medição de performance.
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import type { FastifyInstance } from "fastify";
import type { Configuracao } from "../config/env.js";
import { ErroMuitasRequisicoes } from "../shared/erros.js";

const GRUPOS_DO_IPV6 = 8;
const GRUPOS_DO_PREFIXO = 4;

/** Os 8 grupos de 16 bits de um IPv6 (aceita "::"), ou null se não for um IPv6 simples. */
function gruposDoIpv6(ip: string): number[] | null {
  const partes = ip.split("::");
  if (partes.length > 2) return null;
  const separar = (texto: string | undefined) => (texto ? texto.split(":") : []);
  const inicio = separar(partes[0]);
  const fim = separar(partes[1]);
  const faltam = GRUPOS_DO_IPV6 - inicio.length - fim.length;
  if (partes.length === 1 ? faltam !== 0 : faltam < 1) return null;
  const grupos = [...inicio, ...Array.from({ length: partes.length === 1 ? 0 : faltam }, () => "0"), ...fim];
  if (!grupos.every((grupo) => /^[0-9a-f]{1,4}$/i.test(grupo))) return null;
  return grupos.map((grupo) => Number.parseInt(grupo, 16));
}

/**
 * A chave do limite por IP. IPv4 vale como está; IPv6 vale pelo prefixo /64 (o que uma casa ou um servidor
 * recebe de uma vez): quem tem um bloco /64 troca de endereço a cada pedido e, pelo endereço inteiro,
 * contornaria o limite. IPv4 mapeado em IPv6 (::ffff:a.b.c.d) vale como o próprio IPv4.
 */
export function chaveDoIp(ip: string): string {
  if (!ip.includes(":")) return ip;
  const mapeado = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i.exec(ip);
  if (mapeado?.[1]) return mapeado[1];
  const grupos = gruposDoIpv6(ip.split("%")[0] ?? ip);
  if (!grupos) return ip;
  // IPv4 mapeado em hexadecimal (::ffff:c000:201): vale como o próprio IPv4, e não como o bloco do loopback.
  const [g0, g1, g2, g3, g4, g5, g6 = 0, g7 = 0] = grupos;
  if ([g0, g1, g2, g3, g4].every((grupo) => grupo === 0) && g5 === 0xffff) {
    return [g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff].join(".");
  }
  return `${grupos
    .slice(0, GRUPOS_DO_PREFIXO)
    .map((grupo) => grupo.toString(16))
    .join(":")}::/64`;
}

export async function registrarSeguranca(app: FastifyInstance, configuracao: Configuracao): Promise<void> {
  await app.register(helmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] },
    },
    hsts: { maxAge: 63_072_000, includeSubDomains: true },
  });

  app.addHook("onSend", async (_pedido, resposta) => {
    if (!resposta.hasHeader("cache-control")) void resposta.header("cache-control", "no-store");
    // O plugin de CORS manda Allow-Credentials mesmo para origem recusada. Sem origem
    // permitida, nenhum cabeçalho de CORS sai (CA4.2).
    if (!resposta.hasHeader("access-control-allow-origin")) resposta.removeHeader("access-control-allow-credentials");
  });

  await app.register(cors, {
    origin: configuracao.origensDoCors.length ? configuracao.origensDoCors : false,
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
  });

  await app.register(rateLimit, {
    max: configuracao.limiteGeralPorMinuto,
    timeWindow: "1 minute",
    allowList: configuracao.ipsForaDoLimite,
    keyGenerator: (pedido) => chaveDoIp(pedido.ip),
    errorResponseBuilder: () => new ErroMuitasRequisicoes(),
  });
}

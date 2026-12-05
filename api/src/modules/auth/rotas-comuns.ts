// O que as rotas da administração (acesso, Minha conta e usuários) têm em comum (spec 002; plano §2): o tamanho
// do corpo, o limite por IP das rotas de acesso, quem faz a requisição, os parâmetros e corpos mais usados e a
// pessoa como a API a mostra (lista fechada de campos, RN26).
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { chaveDoIp } from "../../plugins/seguranca.js";
import { ErroNaoAutenticado } from "../../shared/erros.js";
import type { Autenticacao } from "./autenticacao.js";

/** Só JSON, corpo de até 10 KB. */
export const LIMITE_DO_CORPO = 10 * 1024;

/**
 * O limite por IP das rotas de acesso (RN22, CA5.3), antes de qualquer hash: `max` pedidos em 15 minutos, contados
 * pela chave do IP (no IPv6, o bloco /64).
 */
export function limiteDeAcessoPorIp(max: number) {
  return {
    max,
    timeWindow: "15 minutes",
    keyGenerator: (pedido: { ip: string }) => chaveDoIp(pedido.ip),
  };
}

/** Quem faz a requisição. Nas rotas que não são públicas, o plugin `acesso` já garantiu que há sessão válida. */
export function autenticacaoDe(pedido: FastifyRequest): Autenticacao {
  const autenticacao = pedido.autenticacao;
  if (!autenticacao) throw new ErroNaoAutenticado();
  return autenticacao;
}

/** `{id}` da URL: sempre um identificador válido (400 se não for). */
export const parametrosComId = z.strictObject({ id: z.uuid({ error: "Identificador inválido." }) });

/** Rotas sem corpo: se vier, campo desconhecido é recusado como em toda rota. */
export const corpoVazio = z.strictObject({}).nullish();

/** A pessoa ativa como a API a mostra (login, convite aceito, senha redefinida, Minha conta). */
export const esquemaDoUsuarioAtivo = z.object({
  id: z.string(),
  nome: z.string(),
  email: z.string(),
  papel: z.enum(["admin", "editor"]),
  situacao: z.literal("ativo"),
  ultimoAcesso: z.string().nullable(),
  criadoEm: z.string(),
});

/** A pessoa para a resposta: só os campos da lista e as datas em ISO. */
export function pessoaParaSaida<Situacao extends string>(usuario: {
  id: string;
  nome: string;
  email: string;
  papel: "admin" | "editor";
  situacao: Situacao;
  ultimoAcesso: Date | null;
  criadoEm: Date;
}) {
  return {
    id: usuario.id,
    nome: usuario.nome,
    email: usuario.email,
    papel: usuario.papel,
    situacao: usuario.situacao,
    ultimoAcesso: usuario.ultimoAcesso?.toISOString() ?? null,
    criadoEm: usuario.criadoEm.toISOString(),
  };
}

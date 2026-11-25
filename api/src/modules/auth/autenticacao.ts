// Autenticação por sessão (spec 002, T008; RN16; CA3.1, CA3.3, CA3.4, CA3.5, CA4.8).
// Recebe o valor do cookie e devolve quem é, ou null se a sessão não vale (vencida, apagada ou de
// pessoa que não está ativa; para quem chama, é tudo "sessão expirada"). Roda em TODA requisição
// autenticada, então: o formato do token é conferido antes de qualquer hash ou consulta (cookie
// impossível nem chega ao banco), a consulta é uma só (sessão e pessoa juntas) e o papel vem dela a
// cada vez, sem cache (papel novo vale na próxima requisição). Renovar a validade e gravar o "último
// uso" acontece depois, sem a requisição esperar e no máximo uma vez por minuto (`tocarSessao`).
import type { PrismaClient } from "../../generated/prisma/client.js";
import type { Relogio } from "../../shared/relogio.js";
import { buscarValidaComPessoa } from "./sessoes.repositorio.js";
import { RegistroDeUsoDaSessao, tocarSessao, type ConfiguracaoDeSessao } from "./sessoes.js";
import { FORMATO_DO_TOKEN, hashDoToken } from "./tokens.js";

export interface Autenticacao {
  sessao: { id: string; lembrar: boolean; expiraEm: Date; limiteEm: Date };
  /** Só o que as rotas precisam: nunca o hash da senha nem campo interno (RN26). */
  usuario: { id: string; nome: string; email: string; papel: "admin" | "editor" };
  /**
   * Só quando esta requisição renovou a sessão (no máximo uma vez por minuto): a nova validade e o instante
   * em que foi calculada. O plugin `acesso` reemite o cookie do "Manter conectado" com o Max-Age que resta.
   */
  renovacao?: { expiraEm: Date; agora: Date };
}

/** O que o plugin `acesso` chama: o valor do cookie entra, a pessoa (ou null) sai. */
export type Autenticar = (valorDoCookie: string) => Promise<Autenticacao | null>;

export function criarAutenticacao({
  cliente,
  configuracao,
  relogio,
  aoFalhar,
}: {
  cliente: PrismaClient;
  configuracao: ConfiguracaoDeSessao;
  relogio: Relogio;
  /** Aviso (só o nome do erro) quando a renovação não pôde ser gravada. */
  aoFalhar?: (falha: { nome: string }) => void;
}): Autenticar {
  const registro = new RegistroDeUsoDaSessao();

  return async (valorDoCookie) => {
    if (!FORMATO_DO_TOKEN.test(valorDoCookie)) return null;
    const agora = new Date(relogio.agora());
    const achada = await buscarValidaComPessoa(cliente, { tokenHash: hashDoToken(valorDoCookie), agora });
    // O banco garante nome e e-mail em quem está ativo; sem eles, não é uma conta utilizável.
    if (!achada?.usuario.nome || !achada.usuario.email) return null;

    // Sem esperar: tocarSessao nunca rejeita e só escreve uma vez por minuto por sessão.
    let renovacao: Autenticacao["renovacao"];
    void tocarSessao(cliente, registro, {
      sessao: { id: achada.id, lembrar: achada.lembrar, limiteEm: achada.limiteEm },
      agora,
      configuracao,
      ...(aoFalhar && { aoFalhar }),
      aoRenovar: (expiraEm) => {
        renovacao = { expiraEm, agora };
      },
    });

    return {
      sessao: { id: achada.id, lembrar: achada.lembrar, expiraEm: achada.expiraEm, limiteEm: achada.limiteEm },
      usuario: {
        id: achada.usuario.id,
        nome: achada.usuario.nome,
        email: achada.usuario.email,
        papel: achada.usuario.papel,
      },
      ...(renovacao && { renovacao }),
    };
  };
}

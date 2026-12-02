// Login (spec 002, T009; RN11, RN12, RN24, RN25, RN28; CA1.3, CA3.3, CA3.9, CA4.5, CA4.6, CA4.10, CA5.1,
// CA7.1, CA7.3, CA7.5, CA7.7, CA7.10). A ordem é a da RN12: 1) bloqueio, 2) senha, 3) situação.
//
// - A tentativa é reservada ANTES do hash (bloqueio.ts): no máximo cinco senhas são avaliadas, mesmo em
//   paralelo. Bloqueada: 423 sem calcular hash, igual para e-mail que existe e que não existe.
// - Todo caminho sem hash válido (e-mail inexistente, convite pendente) confere a senha contra o HASH
//   FALSO, passando pela mesma fila de hash: o trabalho e o tempo são os do caso real (CA7.1).
// - Nenhuma conexão do banco fica aberta durante o hash: hash antes, transação curta depois.
// - A transação do sucesso começa por um UPDATE que zera a contagem e SÓ casa com `situacao = 'ativo'`:
//   ele espera a trava de uma desativação em andamento e reavalia, então nenhuma sessão nasce para conta
//   desativada (CA4.10). (Um `FOR SHARE` seguido de UPDATE em dois logins simultâneos daria deadlock.)
// - Falha de conta que existe: `atividade` (login_falha) e, no bloqueio, `conta_bloqueada` + aviso por
//   e-mail, tudo pela fila e DEPOIS da resposta. E-mail desconhecido: só o log de segurança.
import type { ConfiguracaoDeAcesso } from "../../config/env.js";
import type { PrismaClient } from "../../generated/prisma/client.js";
import { gerarTokenCsrf } from "../../plugins/csrf.js";
import {
  ErroContaBloqueada,
  ErroContaDesativada,
  ErroCredenciaisInvalidas,
  ErroIndisponivel,
} from "../../shared/erros.js";
import type { Relogio } from "../../shared/relogio.js";
import { registrarAtividade } from "../atividades/atividades.js";
import type { FilaDeTarefas } from "../email/fila-de-tarefas.js";
import type { Limpeza } from "../limpeza/limpeza.js";
import { identificadorDoEmail, type LogDeSeguranca } from "../seguranca/seguranca.js";
import type { Avisos } from "./avisos.js";
import {
  devolverTentativaDesconhecida,
  devolverTentativaDoUsuario,
  reservarTentativaDesconhecida,
  reservarTentativaDoUsuario,
  type Reserva,
} from "./bloqueio.js";
import type { FilaDeHash } from "./fila-de-hash.js";
import { verificarHash } from "./senha.js";
import { criarSessao } from "./sessoes.js";
import { apagarPorHash } from "./sessoes.repositorio.js";
import { FORMATO_DO_TOKEN, hashDoToken } from "./tokens.js";
import { buscarParaLogin, registrarAcessoSeAtiva, zerarContagemDeErros } from "./usuarios.repositorio.js";

export interface PedidoDeLogin {
  email: string;
  senha: string;
  manterConectado: boolean;
  ip: string | undefined;
  userAgent: string | undefined;
  requisicaoId: string | undefined;
  /** Valor do cookie de sessão que veio na requisição, se veio (CA7.5). */
  cookieAntigo?: string;
}

export interface UsuarioLogado {
  id: string;
  nome: string;
  email: string;
  papel: "admin" | "editor";
  situacao: "ativo";
  ultimoAcesso: Date;
  criadoEm: Date;
}

export interface ResultadoDoLogin {
  usuario: UsuarioLogado;
  token: string;
  csrfToken: string;
  sessao: { id: string; lembrar: boolean; expiraEm: Date; limiteEm: Date };
}

export interface ServicoDeLogin {
  entrar(pedido: PedidoDeLogin): Promise<ResultadoDoLogin>;
  /** Sai: apaga só a sessão deste cookie. Sempre dá certo (cookie ausente, lixo ou desconhecido: nada a apagar). */
  sair(cookie: string | undefined): Promise<void>;
}

export interface DependenciasDoLogin {
  banco: PrismaClient;
  relogio: Relogio;
  configuracao: ConfiguracaoDeAcesso;
  filaDeHash: FilaDeHash;
  /** Hash de uma senha que ninguém conhece (`criarHashFalso`), criado na subida do servidor. */
  hashFalso: string;
  chaveCsrf: Buffer;
  chaveDoEmail: Buffer;
  seguranca: LogDeSeguranca;
  avisos: Avisos;
  filaDeTarefas: FilaDeTarefas;
  /** Avisada a cada tentativa nova de e-mail desconhecido, para conferir o teto da tabela (T015). */
  limpeza: Pick<Limpeza, "contarTentativaNova">;
}

export function criarServicoDeLogin(dependencias: DependenciasDoLogin): ServicoDeLogin {
  const { banco, relogio, configuracao, filaDeHash, hashFalso, seguranca, avisos, filaDeTarefas, limpeza } =
    dependencias;
  const regras = configuracao.bloqueio;

  /**
   * Registra em `atividade` pela fila, fora da requisição. Fila cheia: o registro é descartado, com rastro no
   * log de segurança (`atividade_descartada`). Os `essencial` (o bloqueio: uma linha por bloqueio, só de conta
   * que existe, no máximo um a cada pausa) são gravados direto nesse caso, porque são a trilha de auditoria.
   */
  async function registrarDepois(
    usuarioId: string,
    acao: string,
    ip: string | undefined,
    requisicaoId: string | undefined,
    essencial = false,
  ): Promise<void> {
    const gravar = () =>
      registrarAtividade(banco, { usuarioId, acao, ip, agora: new Date(relogio.agora()) }).catch(() => {
        seguranca.registrar("atividade_falhou", { usuarioId, requisicaoId });
      });
    if (filaDeTarefas.agendar("avisos", gravar)) return;
    seguranca.registrar("atividade_descartada", { usuarioId, requisicaoId });
    if (essencial) await gravar();
  }

  async function entrarComVaga(pedido: PedidoDeLogin, bilhete: () => void): Promise<ResultadoDoLogin> {
    const agora = new Date(relogio.agora());
    const emailNormalizado = pedido.email.trim().toLowerCase();
    const ident = identificadorDoEmail(dependencias.chaveDoEmail, emailNormalizado);
    const comum = { ip: pedido.ip, requisicaoId: pedido.requisicaoId };

    const usuario = await buscarParaLogin(banco, emailNormalizado);
    // Só quem já tem senha e já entrou um dia (ativo ou desativado) tem hash real; o resto (inexistente,
    // convite pendente) confere contra o hash falso e conta no contador por e-mail.
    const real =
      usuario?.senhaHash && (usuario.situacao === "ativo" || usuario.situacao === "desativado") ? usuario : null;

    let reserva: Reserva;
    if (real) reserva = await reservarTentativaDoUsuario(banco, { usuarioId: real.id, agora, regras });
    else {
      reserva = await reservarTentativaDesconhecida(banco, { chave: ident, agora, regras });
      // Linha nova (ou vencida que recomeçou): conta para o teto da tabela, sem esperar nem mudar a resposta.
      if (reserva.numero === 1) limpeza.contarTentativaNova();
    }

    if (reserva.bloqueada) {
      seguranca.registrar("login_bloqueado", { ...comum, ident, usuarioId: real?.id });
      throw new ErroContaBloqueada();
    }

    let confere: boolean;
    try {
      confere = await filaDeHash.executar(() => verificarHash(pedido.senha, real?.senhaHash ?? hashFalso), bilhete);
    } catch (erro) {
      // Fila cheia (503) ou falha: o hash nem foi calculado, então a tentativa volta (não é senha errada).
      const eraBloqueio = reserva.numero >= regras.tentativas;
      const devolver = real
        ? devolverTentativaDoUsuario(banco, { usuarioId: real.id, tentativas: regras.tentativas, eraBloqueio })
        : devolverTentativaDesconhecida(banco, { chave: ident, tentativas: regras.tentativas, eraBloqueio });
      // Se nem a devolução couber (pool esgotado), a tentativa fica contada: deixa o rastro.
      await devolver.catch(() => {
        seguranca.registrar("tentativa_nao_devolvida", { ...comum, ident, usuarioId: real?.id });
      });
      throw erro;
    }

    if (!real || !confere) {
      const bloqueou = reserva.numero >= regras.tentativas;
      if (real) {
        await registrarDepois(real.id, "login_falha", pedido.ip, pedido.requisicaoId);
        if (bloqueou) {
          await registrarDepois(real.id, "conta_bloqueada", pedido.ip, pedido.requisicaoId, true);
          if (real.situacao === "ativo" && real.nome && real.email) {
            avisos.contaBloqueada({
              usuarioId: real.id,
              nome: real.nome,
              email: real.email,
              ...(pedido.ip && { ip: pedido.ip }),
              ...(pedido.requisicaoId && { requisicaoId: pedido.requisicaoId }),
            });
          }
        }
      }
      seguranca.registrar(bloqueou ? "conta_bloqueada" : "login_falhou", { ...comum, ident, usuarioId: real?.id });
      throw new ErroCredenciaisInvalidas();
    }

    // Senha certa de conta que existe.
    if (real.situacao === "desativado") {
      await zerarContagemDeErros(banco, real.id).catch(() => undefined);
      seguranca.registrar("login_conta_desativada", { ...comum, ident, usuarioId: real.id });
      throw new ErroContaDesativada();
    }

    const resultado = await banco.$transaction(async (tx) => {
      // Desativada no meio do caminho: nenhuma sessão nasce.
      if (!(await registrarAcessoSeAtiva(tx, { usuarioId: real.id, agora }))) return null;
      if (pedido.cookieAntigo && FORMATO_DO_TOKEN.test(pedido.cookieAntigo)) {
        await apagarPorHash(tx, hashDoToken(pedido.cookieAntigo));
      }
      const criada = await criarSessao(tx, {
        usuarioId: real.id,
        lembrar: pedido.manterConectado,
        userAgent: pedido.userAgent,
        ip: pedido.ip,
        agora,
        configuracao: configuracao.sessao,
      });
      await registrarAtividade(tx, { usuarioId: real.id, acao: "login", ip: pedido.ip, agora });
      return criada;
    });
    if (!resultado) throw new ErroContaDesativada();

    seguranca.registrar("login_ok", { ...comum, ident, usuarioId: real.id });
    return {
      usuario: {
        id: real.id,
        nome: real.nome ?? "",
        email: real.email ?? emailNormalizado,
        papel: real.papel,
        situacao: "ativo",
        ultimoAcesso: agora,
        criadoEm: real.criadoEm,
      },
      token: resultado.token,
      csrfToken: gerarTokenCsrf(dependencias.chaveCsrf, resultado.sessao.id),
      sessao: resultado.sessao,
    };
  }

  async function sair(cookie: string | undefined): Promise<void> {
    if (cookie && FORMATO_DO_TOKEN.test(cookie)) await apagarPorHash(banco, hashDoToken(cookie));
  }

  // 503 de porta cheia: uma linha por segundo no log de segurança, com a contagem (uma rajada não vira
  // uma rajada de log).
  let semVagaContagem = 0;
  let semVagaUltimoLog = -Infinity;
  function registrarSemVaga(comum: { ip: string | undefined; requisicaoId: string | undefined }): void {
    semVagaContagem += 1;
    const agora = relogio.agora();
    if (agora - semVagaUltimoLog < 1000) return;
    semVagaUltimoLog = agora;
    seguranca.registrar("hash_sem_vaga", { ...comum, quantidade: semVagaContagem });
    semVagaContagem = 0;
  }

  /**
   * A vaga na fila de hash é reservada AQUI, de forma síncrona e antes de qualquer `await`: dos 50 pedidos
   * simultâneos, só os que cabem seguem para o banco; os outros recebem 503 sem custo (sem ler o banco,
   * reservar tentativa nem criar linha de e-mail desconhecido). O bilhete é consumido por `executar` ou
   * liberado aqui no fim (423, erro, desativada).
   */
  async function entrar(pedido: PedidoDeLogin): Promise<ResultadoDoLogin> {
    const bilhete = filaDeHash.reservarVaga();
    if (!bilhete) {
      registrarSemVaga({ ip: pedido.ip, requisicaoId: pedido.requisicaoId });
      throw new ErroIndisponivel(1);
    }
    try {
      return await entrarComVaga(pedido, bilhete);
    } finally {
      bilhete();
    }
  }

  return { entrar, sair };
}

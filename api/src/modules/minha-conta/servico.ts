// Minha conta (spec 002, T012; RN15, RN17, RN20; CA1.13 a CA1.13d, CA1.14, CA3.7, CA3.11, CA4.7, CA5.10,
// CA5.11): a própria pessoa muda o nome, a senha e o e-mail, e vê e desconecta os próprios aparelhos.
//
// - A senha ATUAL, pedida para trocar a senha ou o e-mail, passa pela fila de hash e conta nas MESMAS
//   tentativas do login (a tentativa é reservada antes do hash; no limite, 423; errar é 403, nunca 401).
// - Trocar a senha usa dois hashes, um depois do outro (conferir a atual, gerar a nova), nunca aninhados e
//   nunca dentro de transação. Encerra as outras sessões e mata os links de redefinição; o aviso sai depois.
// - Trocar o e-mail não muda nada até a confirmação no endereço NOVO; o endereço ANTIGO recebe um aviso do
//   pedido e outro da confirmação (o e-mail novo vai mascarado). Confirmar derruba TODAS as sessões.
import type { ConfiguracaoDeAcesso } from "../../config/env.js";
import type { PrismaClient } from "../../generated/prisma/client.js";
import { gerarTokenCsrf } from "../../plugins/csrf.js";
import { traduzirErroDoBanco } from "../../shared/erros-do-banco.js";
import {
  ErroContaBloqueada,
  ErroDeConflito,
  ErroDeValidacao,
  ErroIndisponivel,
  ErroLinkInvalido,
  ErroMuitasRequisicoes,
  ErroNaoEncontrado,
  ErroSenhaAtualIncorreta,
  ErroSessaoExpirada,
} from "../../shared/erros.js";
import type { Relogio } from "../../shared/relogio.js";
import { registrarAtividade } from "../atividades/atividades.js";
import type { Avisos } from "../auth/avisos.js";
import { devolverTentativaDoUsuario, reservarTentativaDoUsuario } from "../auth/bloqueio.js";
import type { FilaDeHash } from "../auth/fila-de-hash.js";
import { gerarHash, problemaDaSenha, verificarHash } from "../auth/senha.js";
import {
  listarSessoes,
  revogarOutrasSessoes,
  revogarSessao,
  revogarTodasAsSessoes,
  type SessaoListada,
} from "../auth/sessoes.js";
import { sessaoDaPessoaPorHash, sessaoExiste } from "../auth/sessoes.repositorio.js";
import {
  FORMATO_DO_TOKEN,
  consultarLink,
  consumirToken,
  emitirToken,
  hashDoToken,
  invalidarTokensDoUsuario,
} from "../auth/tokens.js";
import { gravarSenha, travarUsuario, zerarContagemDeErros } from "../auth/usuarios.repositorio.js";
import type { EmailSender } from "../email/email.js";
import type { FilaDeTarefas } from "../email/fila-de-tarefas.js";
import type { ligacoesDaAdmin } from "../email/modelos.js";
import type { LogDeSeguranca } from "../seguranca/seguranca.js";
import { contarEnviosDe, travarEnviosDe } from "../usuarios/usuarios.repositorio.js";
import {
  emailEmUso,
  gravarEmail,
  gravarNome,
  lerMinhaConta,
  lerMinhaLinha,
  lerNomeEEmail,
  type MinhaLinha,
} from "./minha-conta.repositorio.js";

const MINUTO_MS = 60 * 1000;
const HORA_MS = 60 * MINUTO_MS;

interface Quem {
  usuarioId: string;
  sessaoId: string;
  ip: string | undefined;
  requisicaoId: string | undefined;
}

export interface MinhaConta {
  usuario: {
    id: string;
    nome: string;
    email: string;
    papel: "admin" | "editor";
    situacao: "ativo";
    ultimoAcesso: Date | null;
    criadoEm: Date;
  };
  /** Derivado da sessão: pode ser devolvido a qualquer momento (o front o rebusca depois de trocar o segredo). */
  csrfToken: string;
  /** O e-mail novo, enquanto a troca não foi confirmada. */
  emailPendente?: string;
}

export interface ServicoDeMinhaConta {
  ver(quem: Quem): Promise<MinhaConta>;
  editar(pedido: Quem & { nome?: string; emailNovo?: string; senhaAtual?: string }): Promise<{
    usuario: MinhaConta["usuario"];
    emailPendente?: string;
  }>;
  trocarSenha(pedido: Quem & { senhaAtual: string; senhaNova: string }): Promise<void>;
  listarSessoes(quem: Quem): Promise<SessaoListada[]>;
  desconectarSessao(pedido: Quem & { id: string }): Promise<void>;
  sairDeTodosOsOutros(quem: Quem): Promise<void>;
  /**
   * Pública: o link vem do e-mail novo, sem sessão. `cookie` é o da sessão deste navegador, se houver: a resposta
   * diz se ele era da pessoa (e caiu junto com as outras), para a rota só apagar o cookie nesse caso.
   */
  confirmarTrocaDeEmail(pedido: {
    token: string;
    cookie?: string;
    ip: string | undefined;
    requisicaoId: string | undefined;
  }): Promise<{ encerrouEsteNavegador: boolean }>;
}

export interface DependenciasDeMinhaConta {
  banco: PrismaClient;
  relogio: Relogio;
  configuracao: ConfiguracaoDeAcesso;
  filaDeHash: FilaDeHash;
  chaveCsrf: Buffer;
  seguranca: LogDeSeguranca;
  avisos: Avisos;
  email: EmailSender;
  ligacoes: ReturnType<typeof ligacoesDaAdmin>;
  filaDeEnvio: FilaDeTarefas;
  filaDoBanco: FilaDeTarefas;
}

export function criarServicoDeMinhaConta(dependencias: DependenciasDeMinhaConta): ServicoDeMinhaConta {
  const { banco, relogio, configuracao, filaDeHash, seguranca, avisos } = dependencias;
  const regras = configuracao.bloqueio;
  const agoraDate = () => new Date(relogio.agora());

  /** A pessoa tem de estar ativa: senão a sessão já não valeria, e a resposta é a de "não encontrada". */
  async function minhaLinha(usuarioId: string): Promise<MinhaLinha> {
    const linha = await lerMinhaLinha(banco, usuarioId);
    if (!linha) throw new ErroNaoEncontrado();
    return linha;
  }

  const paraSaida = (linha: Omit<MinhaLinha, "senhaHash">, nome = linha.nome): MinhaConta["usuario"] => ({
    id: linha.id,
    nome,
    email: linha.email,
    papel: linha.papel,
    situacao: "ativo",
    ultimoAcesso: linha.ultimoAcesso,
    criadoEm: linha.criadoEm,
  });

  /**
   * Confere a senha ATUAL, contando nas mesmas tentativas do login: reserva a tentativa antes do hash (423 se a
   * conta está em pausa, sem hash), passa pela fila de hash, devolve a tentativa se o hash nem rodou (503) e
   * zera a contagem se acertou. Errar é 403 `senha_atual_incorreta`; no limite, grava o bloqueio e avisa.
   */
  async function conferirSenhaAtual(linha: MinhaLinha, senhaAtual: string, quem: Quem): Promise<void> {
    const bilhete = filaDeHash.reservarVaga();
    if (!bilhete) throw new ErroIndisponivel(1);
    const comum = { ip: quem.ip, requisicaoId: quem.requisicaoId, usuarioId: linha.id };
    try {
      const reserva = await reservarTentativaDoUsuario(banco, { usuarioId: linha.id, agora: agoraDate(), regras });
      if (reserva.bloqueada) throw new ErroContaBloqueada();
      const bloqueou = reserva.numero >= regras.tentativas;
      let confere: boolean;
      try {
        confere = await filaDeHash.executar(() => verificarHash(senhaAtual, linha.senhaHash), bilhete);
      } catch (erro) {
        await devolverTentativaDoUsuario(banco, {
          usuarioId: linha.id,
          tentativas: regras.tentativas,
          eraBloqueio: bloqueou,
        }).catch(() => {
          seguranca.registrar("tentativa_nao_devolvida", comum);
        });
        throw erro;
      }
      if (!confere) {
        seguranca.registrar(bloqueou ? "conta_bloqueada" : "senha_atual_incorreta", comum);
        if (bloqueou) {
          // A trilha de auditoria do bloqueio (uma linha por bloqueio) e o aviso por e-mail, como no login.
          await registrarAtividade(banco, {
            usuarioId: linha.id,
            acao: "conta_bloqueada",
            ip: quem.ip,
            agora: agoraDate(),
          }).catch(() => {
            seguranca.registrar("atividade_falhou", comum);
          });
          avisos.contaBloqueada({
            usuarioId: linha.id,
            nome: linha.nome,
            email: linha.email,
            ...(quem.ip && { ip: quem.ip }),
            ...(quem.requisicaoId && { requisicaoId: quem.requisicaoId }),
          });
        }
        throw new ErroSenhaAtualIncorreta();
      }
      await zerarContagemDeErros(banco, linha.id);
    } finally {
      bilhete();
    }
  }

  return {
    async ver(quem) {
      const linha = await lerMinhaConta(banco, { id: quem.usuarioId, agora: agoraDate() });
      if (!linha) throw new ErroNaoEncontrado();
      return {
        usuario: paraSaida(linha),
        csrfToken: gerarTokenCsrf(dependencias.chaveCsrf, quem.sessaoId),
        ...(linha.emailPendente && { emailPendente: linha.emailPendente }),
      };
    },

    async editar({ nome, emailNovo: bruto, senhaAtual, ...quem }) {
      const agora = agoraDate();
      // Mesmo chamado direto (sem o Zod da rota): sem espaços nas pontas e em minúsculas.
      const emailNovo = bruto?.trim().toLowerCase();
      if (emailNovo !== undefined && senhaAtual === undefined) {
        throw new ErroDeValidacao({ senhaAtual: "Informe a senha atual para trocar o e-mail." });
      }
      const linha = await minhaLinha(quem.usuarioId);
      if (emailNovo === undefined) {
        if (nome !== undefined) {
          await banco.$transaction(async (tx) => {
            await gravarNome(tx, { id: linha.id, nome });
            await registrarAtividade(tx, { usuarioId: linha.id, acao: "nome_alterado", ip: quem.ip, agora });
          });
        }
        return { usuario: paraSaida(linha, nome ?? linha.nome) };
      }

      if (emailNovo === linha.email) throw new ErroDeConflito({ emailNovo: "Este já é o seu e-mail." });
      // O teto de e-mails por hora, conferido antes do hash (barato, sem gastar tentativa). A conferência exata
      // fica na transação, sob a trava de envios: dois pedidos ao mesmo tempo podem passar daqui juntos.
      const umaHoraAtras = new Date(agora.getTime() - HORA_MS);
      if (
        (await contarEnviosDe(banco, { usuarioId: linha.id, desde: umaHoraAtras })) >= configuracao.limiteEmailsPorHora
      ) {
        throw new ErroMuitasRequisicoes();
      }
      await conferirSenhaAtual(linha, senhaAtual ?? "", quem);

      let token: string;
      try {
        token = await banco.$transaction(async (tx) => {
          await travarEnviosDe(tx, linha.id);
          // Ordem de travas do plano: depois da de envios, a linha da pessoa. Se foi desativada enquanto a
          // senha atual era conferida, o link não nasce (a desativação já invalidou os outros).
          const travada = await travarUsuario(tx, linha.id);
          if (travada?.situacao !== "ativo") throw new ErroNaoEncontrado();
          // Se a dona trocou ou redefiniu a senha enquanto a senha atual era conferida, esta sessão caiu
          // junto com a troca pendente: o link novo não pode nascer depois disso.
          if (!(await sessaoExiste(tx, { usuarioId: linha.id, sessaoId: quem.sessaoId }))) {
            throw new ErroSessaoExpirada();
          }
          const enviados = await contarEnviosDe(tx, { usuarioId: linha.id, desde: umaHoraAtras });
          if (enviados >= configuracao.limiteEmailsPorHora) throw new ErroMuitasRequisicoes();
          if (await emailEmUso(tx, emailNovo)) {
            throw new ErroDeConflito({ emailNovo: "Este e-mail já está em uso." });
          }
          if (nome !== undefined) {
            await gravarNome(tx, { id: linha.id, nome });
            await registrarAtividade(tx, { usuarioId: linha.id, acao: "nome_alterado", ip: quem.ip, agora });
          }
          const emitido = await emitirToken(tx, {
            usuarioId: linha.id,
            tipo: "trocar_email",
            validadeMs: configuracao.linkEmailMin * MINUTO_MS,
            agora,
            emailNovo,
          });
          await registrarAtividade(tx, { usuarioId: linha.id, acao: "troca_email_pedida", ip: quem.ip, agora });
          return emitido.token;
        });
      } catch (erro) {
        throw traduzirErroDoBanco(erro);
      }
      const nomeAtual = nome ?? linha.nome;
      const comum = {
        usuarioId: linha.id,
        ...(quem.ip && { ip: quem.ip }),
        ...(quem.requisicaoId && { requisicaoId: quem.requisicaoId }),
      };
      // Os dois e-mails saem depois da resposta, pela fila: o link ao endereço NOVO e o aviso ao ANTIGO.
      avisos.confirmacaoDeEmail({ ...comum, nome: nomeAtual, emailNovo, token });
      avisos.trocaDeEmailPedida({ ...comum, nome: nomeAtual, emailAntigo: linha.email, emailNovo });
      return { usuario: paraSaida(linha, nomeAtual), emailPendente: emailNovo };
    },

    async trocarSenha({ senhaAtual, senhaNova, ...quem }) {
      const agora = agoraDate();
      const linha = await minhaLinha(quem.usuarioId);
      // As regras da senha nova primeiro: barato, sem hash e sem gastar tentativa.
      const problema = problemaDaSenha(senhaNova, { email: linha.email, minimo: configuracao.senhaMinimo });
      if (problema) throw new ErroDeValidacao({ senhaNova: problema });

      await conferirSenhaAtual(linha, senhaAtual, quem);

      // O segundo hash: pega a vaga de novo (as permissões nunca se aninham).
      const bilhete = filaDeHash.reservarVaga();
      if (!bilhete) throw new ErroIndisponivel(1);
      let senhaHash: string;
      try {
        senhaHash = await filaDeHash.executar(() => gerarHash(senhaNova), bilhete);
      } finally {
        bilhete();
      }

      await banco.$transaction(async (tx) => {
        const travada = await travarUsuario(tx, linha.id);
        if (travada?.situacao !== "ativo") throw new ErroNaoEncontrado();
        // A senha mudou por outro caminho durante os hashes (esta sessão caiu junto): não sobrescrever.
        if (!(await sessaoExiste(tx, { usuarioId: linha.id, sessaoId: quem.sessaoId }))) {
          throw new ErroSessaoExpirada();
        }
        await gravarSenha(tx, { usuarioId: linha.id, senhaHash, agora, ativar: false });
        // Também a troca de e-mail pendente: se foi pedida por quem roubou a senha, trocar a senha a cancela.
        await invalidarTokensDoUsuario(tx, { usuarioId: linha.id, agora, tipos: ["redefinir_senha", "trocar_email"] });
        await revogarOutrasSessoes(tx, { usuarioId: linha.id, exceto: quem.sessaoId });
        await registrarAtividade(tx, { usuarioId: linha.id, acao: "senha_alterada", ip: quem.ip, agora });
      });
      avisos.senhaAlterada({
        usuarioId: linha.id,
        nome: linha.nome,
        email: linha.email,
        ...(quem.ip && { ip: quem.ip }),
        ...(quem.requisicaoId && { requisicaoId: quem.requisicaoId }),
      });
    },

    listarSessoes: (quem) =>
      listarSessoes(banco, { usuarioId: quem.usuarioId, atualId: quem.sessaoId, agora: agoraDate() }),

    async desconectarSessao({ id, ...quem }) {
      // Só as próprias: o `usuarioId` entra na condição, então a de outra pessoa nem é tocada (404 igual).
      // Um DELETE só: não precisa de transação em volta (seriam três idas ao banco em vez de uma).
      const apagou = await revogarSessao(banco, { usuarioId: quem.usuarioId, sessaoId: id });
      if (!apagou) throw new ErroNaoEncontrado();
    },

    async sairDeTodosOsOutros(quem) {
      await revogarOutrasSessoes(banco, { usuarioId: quem.usuarioId, exceto: quem.sessaoId });
    },

    async confirmarTrocaDeEmail({ token, cookie, ip, requisicaoId }) {
      const agora = agoraDate();
      if (!FORMATO_DO_TOKEN.test(token)) throw new ErroLinkInvalido();
      const achado = await consultarLink(banco, { token, tipo: "trocar_email", agora });
      if (!achado) {
        seguranca.registrar("link_invalido", { ip, requisicaoId });
        throw new ErroLinkInvalido();
      }
      let resultado: {
        aviso: { nome: string; emailAntigo: string; emailNovo: string };
        encerrouEsteNavegador: boolean;
      } | null;
      try {
        resultado = await banco.$transaction(async (tx) => {
          const travada = await travarUsuario(tx, achado.usuarioId);
          if (travada?.situacao !== "ativo") return null;
          const antes = await lerNomeEEmail(tx, achado.usuarioId);
          const usado = await consumirToken(tx, { token, tipo: "trocar_email", agora });
          if (usado?.usuarioId !== achado.usuarioId || !usado.emailNovo || !antes?.email || !antes.nome) return null;
          // A unicidade do e-mail vale na confirmação: se alguém o recebeu em convite no meio, o UPDATE falha e
          // tudo desfaz (o link não é gasto).
          await gravarEmail(tx, { id: achado.usuarioId, email: usado.emailNovo });
          // Os outros links morrem (invalidados, para a contagem por hora seguir certa) e todas as sessões caem.
          await invalidarTokensDoUsuario(tx, { usuarioId: achado.usuarioId, agora });
          // O cookie deste navegador só é apagado se a sessão era da pessoa (cai junto com as outras): se for de
          // outra pessoa, ela continua conectada.
          const encerrouEsteNavegador =
            cookie !== undefined &&
            FORMATO_DO_TOKEN.test(cookie) &&
            (await sessaoDaPessoaPorHash(tx, { usuarioId: achado.usuarioId, tokenHash: hashDoToken(cookie) }));
          await revogarTodasAsSessoes(tx, achado.usuarioId);
          await registrarAtividade(tx, { usuarioId: achado.usuarioId, acao: "troca_email_confirmada", ip, agora });
          return {
            aviso: { nome: antes.nome, emailAntigo: antes.email, emailNovo: usado.emailNovo },
            encerrouEsteNavegador,
          };
        });
      } catch (erro) {
        const traduzido = traduzirErroDoBanco(erro);
        // O corpo desta rota só tem o link: o conflito não aponta campo, só diz o motivo.
        throw traduzido instanceof ErroDeConflito ? new ErroDeConflito({}, "Este e-mail já está em uso.") : traduzido;
      }
      if (!resultado) {
        seguranca.registrar("link_invalido", { ip, requisicaoId, usuarioId: achado.usuarioId });
        throw new ErroLinkInvalido();
      }
      avisos.trocaDeEmailConfirmada({
        usuarioId: achado.usuarioId,
        ...resultado.aviso,
        ...(ip && { ip }),
        ...(requisicaoId && { requisicaoId }),
      });
      return { encerrouEsteNavegador: resultado.encerrouEsteNavegador };
    },
  };
}

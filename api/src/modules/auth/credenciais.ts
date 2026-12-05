// Aceitar convite, "esqueci a senha" e redefinir senha (spec 002, T010; RN14, RN15, RN23, RN24; CA1.2,
// CA1.6, CA1.6b, CA1.11b, CA2.1, CA2.5, CA2.9, CA4.2, CA4.11, CA5.2, CA5.9, CA6.2, CA6.3, CA7.2, CA7.10).
//
// Aceitar e redefinir (o link de 256 bits já é o identificador, então não há contagem de tentativas):
//  1. o formato do link e uma consulta BARATA dizem se ele vale (CA5.9: link falso não custa hash);
//  2. as regras da senha são conferidas ANTES de gastar o link (senha fraca não o consome);
//  3. a vaga na fila de hash é reservada e o hash é calculado FORA de qualquer transação;
//  4. uma transação curta trava a pessoa (ordem de travas do plano), consome o link de forma atômica e grava a
//     senha, a situação, as sessões e a atividade. Se a pessoa foi desativada no meio, o link já não vale e
//     nenhuma sessão nasce (CA4.11).
// "Esqueci a senha": responde 202 antes de qualquer trabalho (CA7.2); a consulta, o token e o e-mail rodam
// depois, pela fila, com a contagem de 3 por hora feita sob a trava da pessoa (10 pedidos juntos geram no
// máximo 3 e-mails).
import type { ConfiguracaoDeAcesso } from "../../config/env.js";
import type { PrismaClient } from "../../generated/prisma/client.js";
import { gerarTokenCsrf } from "../../plugins/csrf.js";
import { ErroDeValidacao, ErroIndisponivel, ErroLinkInvalido } from "../../shared/erros.js";
import type { Relogio } from "../../shared/relogio.js";
import { MINUTO_MS } from "../../shared/tempo.js";
import { registrarAtividade } from "../atividades/atividades.js";
import type { EmailSender } from "../email/email.js";
import type { FilaDeTarefas } from "../email/fila-de-tarefas.js";
import { emailDeRedefinicao, type ligacoesDaAdmin } from "../email/modelos.js";
import { identificadorDoEmail, type LogDeSeguranca } from "../seguranca/seguranca.js";
import type { Avisos } from "./avisos.js";
import type { FilaDeHash } from "./fila-de-hash.js";
import type { ResultadoDoLogin } from "./login.js";
import { gerarHash, problemaDaSenha } from "./senha.js";
import { criarSessao, revogarTodasAsSessoes } from "./sessoes.js";
import { apagarPorHash } from "./sessoes.repositorio.js";
import {
  FORMATO_DO_TOKEN,
  consultarLink,
  consumirToken,
  contarPedidosNaUltimaHora,
  emitirToken,
  hashDoToken,
  invalidarTokensDoUsuario,
} from "./tokens.js";
import { buscarParaLogin, gravarSenha, travarUsuario } from "./usuarios.repositorio.js";

/** Pedidos de "esqueci a senha" por hora por e-mail (RN14). */
const PEDIDOS_POR_HORA = 3;

export interface PedidoComSenha {
  token: string;
  senha: string;
  manterConectado: boolean;
  ip: string | undefined;
  userAgent: string | undefined;
  requisicaoId: string | undefined;
  /** Valor do cookie de sessão que veio na requisição, se veio (CA7.5). */
  cookieAntigo?: string;
}

export interface ServicoDeCredenciais {
  aceitarConvite(pedido: PedidoComSenha): Promise<ResultadoDoLogin>;
  redefinirSenha(pedido: PedidoComSenha): Promise<ResultadoDoLogin>;
  /** Só agenda o trabalho e volta: a rota responde 202 sem esperar banco nem e-mail. */
  esqueciSenha(pedido: { email: string; ip: string | undefined; requisicaoId: string | undefined }): void;
}

export interface DependenciasDeCredenciais {
  banco: PrismaClient;
  relogio: Relogio;
  configuracao: ConfiguracaoDeAcesso;
  filaDeHash: FilaDeHash;
  chaveCsrf: Buffer;
  chaveDoEmail: Buffer;
  seguranca: LogDeSeguranca;
  avisos: Avisos;
  email: EmailSender;
  ligacoes: ReturnType<typeof ligacoesDaAdmin>;
  filaDeEnvio: FilaDeTarefas;
  filaDoBanco: FilaDeTarefas;
}

export function criarServicoDeCredenciais(dependencias: DependenciasDeCredenciais): ServicoDeCredenciais {
  const { banco, relogio, configuracao, filaDeHash, seguranca, avisos, email, ligacoes, filaDeEnvio, filaDoBanco } =
    dependencias;

  async function consumirComSenha(
    pedido: PedidoComSenha,
    tipo: "convite" | "redefinir_senha",
  ): Promise<ResultadoDoLogin> {
    const agora = new Date(relogio.agora());
    const comum = { ip: pedido.ip, requisicaoId: pedido.requisicaoId };

    // 1. O link vale? Consulta barata, sem hash (CA2.5, CA2.9, CA5.9).
    if (!FORMATO_DO_TOKEN.test(pedido.token)) throw new ErroLinkInvalido();
    const achado = await consultarLink(banco, { token: pedido.token, tipo, agora });
    if (!achado) {
      seguranca.registrar("link_invalido", comum);
      throw new ErroLinkInvalido();
    }

    // 2. As regras da senha (precisam do e-mail da pessoa, que veio com o link), antes de gastá-lo.
    const { nome, email } = achado;
    if (!email || !nome) throw new ErroLinkInvalido();
    const pessoa = { ...achado, nome, email };
    const problema = problemaDaSenha(pedido.senha, { email: pessoa.email, minimo: configuracao.senhaMinimo });
    if (problema) throw new ErroDeValidacao({ senha: problema });

    // 3. A vaga e o hash, fora de qualquer transação (nenhuma conexão do banco presa durante o hash).
    const bilhete = filaDeHash.reservarVaga();
    if (!bilhete) throw new ErroIndisponivel(1);
    let senhaHash: string;
    try {
      senhaHash = await filaDeHash.executar(() => gerarHash(pedido.senha), bilhete);
    } finally {
      bilhete();
    }

    // 4. A transação curta: trava a pessoa, consome o link e grava tudo.
    const situacaoEsperada = tipo === "convite" ? "convidado" : "ativo";
    const resultado = await banco.$transaction(async (tx) => {
      const travada = await travarUsuario(tx, achado.usuarioId);
      if (travada?.situacao !== situacaoEsperada) return null; // desativada ou excluída no meio do caminho
      const usado = await consumirToken(tx, { token: pedido.token, tipo, agora });
      if (usado?.usuarioId !== achado.usuarioId) return null; // outra aba usou primeiro
      await gravarSenha(tx, { usuarioId: achado.usuarioId, senhaHash, agora, ativar: tipo === "convite" });
      if (tipo === "redefinir_senha") {
        // Os outros links de redefinição e a troca de e-mail pendente morrem (quem roubou a senha pode ter pedido
        // a troca para um endereço dele: o aviso manda trocar a senha, e isso tem de fechar a porta), e todas as
        // sessões são encerradas; a pessoa entra com uma nova.
        await invalidarTokensDoUsuario(tx, {
          usuarioId: achado.usuarioId,
          agora,
          tipos: ["redefinir_senha", "trocar_email"],
        });
        await revogarTodasAsSessoes(tx, achado.usuarioId);
      } else if (pedido.cookieAntigo && FORMATO_DO_TOKEN.test(pedido.cookieAntigo)) {
        await apagarPorHash(tx, hashDoToken(pedido.cookieAntigo));
      }
      const criada = await criarSessao(tx, {
        usuarioId: achado.usuarioId,
        lembrar: pedido.manterConectado,
        userAgent: pedido.userAgent,
        ip: pedido.ip,
        agora,
        configuracao: configuracao.sessao,
      });
      await registrarAtividade(tx, {
        usuarioId: achado.usuarioId,
        acao: tipo === "convite" ? "convite_aceito" : "senha_redefinida",
        ip: pedido.ip,
        agora,
      });
      return criada;
    });
    if (!resultado) {
      seguranca.registrar("link_invalido", { ...comum, usuarioId: achado.usuarioId });
      throw new ErroLinkInvalido();
    }

    seguranca.registrar(tipo === "convite" ? "convite_aceito" : "senha_redefinida", {
      ...comum,
      usuarioId: achado.usuarioId,
    });
    // O aviso "sua senha foi alterada" sai DEPOIS da resposta, pela fila (CA7.10, CA6.3).
    if (tipo === "redefinir_senha") {
      avisos.senhaAlterada({
        usuarioId: achado.usuarioId,
        nome: pessoa.nome,
        email: pessoa.email,
        ...(pedido.ip && { ip: pedido.ip }),
        ...(pedido.requisicaoId && { requisicaoId: pedido.requisicaoId }),
      });
    }
    return {
      usuario: {
        id: pessoa.usuarioId,
        nome: pessoa.nome,
        email: pessoa.email,
        papel: pessoa.papel,
        situacao: "ativo",
        ultimoAcesso: agora,
        criadoEm: pessoa.criadoEm,
      },
      token: resultado.token,
      csrfToken: gerarTokenCsrf(dependencias.chaveCsrf, resultado.sessao.id),
      sessao: resultado.sessao,
    };
  }

  /** O trabalho do "esqueci a senha", depois de a resposta já ter saído (roda na fila, faixa "esqueci"). */
  async function trabalhoDoEsqueci(
    emailNormalizado: string,
    comum: { ip: string | undefined; requisicaoId: string | undefined },
  ): Promise<void> {
    const agora = new Date(relogio.agora());
    const pessoa = await buscarParaLogin(banco, emailNormalizado);
    // Só conta ativa recebe link. Conta bloqueada também (RN11): redefinir é o caminho de volta.
    if (pessoa?.situacao !== "ativo" || !pessoa.nome || !pessoa.email) return;
    const { id: usuarioId, nome, email: para } = pessoa;

    // Contar e emitir sob a trava da pessoa: dez pedidos juntos viram, no máximo, três links.
    const token = await banco.$transaction(async (tx) => {
      const travada = await travarUsuario(tx, usuarioId);
      if (travada?.situacao !== "ativo") return null;
      const pedidos = await contarPedidosNaUltimaHora(tx, { usuarioId, tipo: "redefinir_senha", agora });
      if (pedidos >= PEDIDOS_POR_HORA) return null;
      const emitido = await emitirToken(tx, {
        usuarioId,
        tipo: "redefinir_senha",
        validadeMs: configuracao.linkSenhaMin * MINUTO_MS,
        agora,
      });
      return emitido.token;
    });
    if (!token) {
      seguranca.registrar("esqueci_limite_por_hora", { ...comum, usuarioId });
      return;
    }

    const aceito = filaDeEnvio.agendar("esqueci", async () => {
      try {
        await email.enviar({
          para,
          ...emailDeRedefinicao({
            nome,
            link: ligacoes.redefinirSenha(token),
            minutos: configuracao.linkSenhaMin,
          }),
        });
        seguranca.registrar("email_enviado", { usuarioId, requisicaoId: comum.requisicaoId });
      } catch {
        seguranca.registrar("email_falhou", { usuarioId, requisicaoId: comum.requisicaoId });
      }
    });
    if (!aceito) seguranca.registrar("esqueci_descartado", { ...comum, usuarioId });
  }

  return {
    aceitarConvite: (pedido) => consumirComSenha(pedido, "convite"),
    redefinirSenha: (pedido) => consumirComSenha(pedido, "redefinir_senha"),
    esqueciSenha({ email: bruto, ip, requisicaoId }) {
      const emailNormalizado = bruto.trim().toLowerCase();
      const comum = { ip, requisicaoId };
      const aceito = filaDoBanco.agendar("esqueci", () =>
        trabalhoDoEsqueci(emailNormalizado, comum).catch(() => {
          // Erro de banco no segundo plano: o rastro vai ao log, com o identificador e nunca o e-mail.
          seguranca.registrar("esqueci_falhou", {
            ...comum,
            ident: identificadorDoEmail(dependencias.chaveDoEmail, emailNormalizado),
          });
        }),
      );
      if (!aceito) seguranca.registrar("esqueci_descartado", comum);
    },
  };
}

// Gestão de usuários (spec 002, T011; RN3 a RN11; CA1.7 a CA1.12b, CA1.15, CA2.3, CA2.7, CA2.10, CA3.8,
// CA4.1, CA4.4, CA4.9, CA5.6, CA5.11, CA6.1). Só o Administrador chega aqui (o plugin `acesso` já conferiu).
//
// - Tudo que muda o conjunto de Administradores (desativar, excluir, rebaixar) pede PRIMEIRO a trava de
//   transação dos administradores, depois a linha da pessoa, depois token e sessão (ordem do plano). Dois
//   pedidos ao mesmo tempo se enfileiram e o segundo vê o resultado do primeiro: nunca sobra o sistema sem
//   Administrador ativo, e ninguém age sobre si mesmo.
// - Nenhum e-mail sai de dentro de transação: o convite é enviado (e aguardado, com o tempo limite do
//   adaptador) DEPOIS de gravar; os demais avisos vão pela fila.
// - O link do convite só existe na resposta a quem convida (o banco guarda só o hash): a exibição fica em
//   `atividade` (`convite_link_exibido`), sem o link, o nome nem o e-mail.
// - Excluído responde 404 em tudo: para a API ele não existe mais.
import type { ConfiguracaoDeAcesso } from "../../config/env.js";
import type { PrismaClient } from "../../generated/prisma/client.js";
import { traduzirErroDoBanco } from "../../shared/erros-do-banco.js";
import {
  ErroAcaoNaoPermitida,
  ErroDeConflito,
  ErroDeValidacao,
  ErroMuitasRequisicoes,
  ErroNaoEncontrado,
} from "../../shared/erros.js";
import type { Relogio } from "../../shared/relogio.js";
import { DIA_MS, HORA_MS, MINUTO_MS } from "../../shared/tempo.js";
import { registrarAtividade } from "../atividades/atividades.js";
import { revogarTodasAsSessoes } from "../auth/sessoes.js";
import { emitirToken, invalidarTokensDoUsuario, apagarTokensDoUsuario } from "../auth/tokens.js";
import type { EmailSender } from "../email/email.js";
import type { FilaDeTarefas } from "../email/fila-de-tarefas.js";
import { emailDeConvite, emailDeRedefinicao, type ligacoesDaAdmin } from "../email/modelos.js";
import type { LogDeSeguranca } from "../seguranca/seguranca.js";
import {
  atualizarNomeEPapel,
  atualizarSituacao,
  contarEnviosDe,
  contarOutrosAdministradoresAtivos,
  inserirConvidado,
  lerQuemAge,
  listarPagina,
  marcarComoExcluido,
  temConviteVigente,
  travarAdministradores,
  travarEnviosDe,
  travarParaAcao,
  zerarBloqueio,
  type LinhaDoUsuario,
  type SituacaoDaLista,
  type UsuarioDaLista,
} from "./usuarios.repositorio.js";

export const TAMANHO_DA_PAGINA = 25;

type Papel = "admin" | "editor";
interface Quem {
  por: string;
  ip: string | undefined;
}

export interface Convite {
  /** `false` se o serviço de e-mail estava fora: a pessoa não recebeu, e quem convidou copia o link. */
  emailEnviado: boolean;
  /** O link, só nesta resposta. */
  link: string;
}

export interface ServicoDeUsuarios {
  convidar(
    pedido: Quem & { nome: string; email: string; papel: Papel },
  ): Promise<{ usuario: UsuarioDaLista; convite: Convite }>;
  reenviarConvite(pedido: Quem & { id: string }): Promise<{ convite: Convite }>;
  listar(pedido: {
    pagina: number;
    situacao?: SituacaoDaLista;
  }): Promise<{ itens: UsuarioDaLista[]; total: number; pagina: number }>;
  editar(pedido: Quem & { id: string; nome?: string; papel?: Papel }): Promise<{ usuario: UsuarioDaLista }>;
  desativar(pedido: Quem & { id: string }): Promise<{ usuario: UsuarioDaLista }>;
  reativar(pedido: Quem & { id: string }): Promise<{ usuario: UsuarioDaLista }>;
  desbloquear(pedido: Quem & { id: string; enviarLinkDeSenha: boolean }): Promise<{ usuario: UsuarioDaLista }>;
  excluir(pedido: Quem & { id: string; confirmacao: string }): Promise<void>;
}

export interface DependenciasDeUsuarios {
  banco: PrismaClient;
  relogio: Relogio;
  configuracao: ConfiguracaoDeAcesso;
  email: EmailSender;
  ligacoes: ReturnType<typeof ligacoesDaAdmin>;
  seguranca: LogDeSeguranca;
  filaDeEnvio: FilaDeTarefas;
}

/** A situação mostrada, derivada da linha (e de haver ou não convite ainda válido); no SQL, `situacaoDerivada`. */
function situacaoDaLinha(linha: LinhaDoUsuario, agora: Date, conviteVigente: boolean): SituacaoDaLista {
  if (linha.situacao === "convidado") return conviteVigente ? "convite_pendente" : "convite_expirado";
  if (linha.situacao === "ativo") {
    return linha.bloqueadoAte && linha.bloqueadoAte > agora ? "bloqueado" : "ativo";
  }
  return "desativado";
}

export function criarServicoDeUsuarios(dependencias: DependenciasDeUsuarios): ServicoDeUsuarios {
  const { banco, relogio, configuracao, email, ligacoes, seguranca, filaDeEnvio } = dependencias;
  const agoraDate = () => new Date(relogio.agora());

  const nega = (mensagem: string) => new ErroAcaoNaoPermitida(mensagem);

  /** Tem de existir (e não estar excluído): senão 404, a mesma resposta de um id que nunca existiu. */
  const existente = (linha: LinhaDoUsuario | null): LinhaDoUsuario => {
    if (!linha) throw new ErroNaoEncontrado();
    return linha;
  };

  async function conferirTetoDeEmails(
    tx: Parameters<typeof contarEnviosDe>[0],
    { usuarioId, agora }: { usuarioId: string; agora: Date },
  ) {
    const enviados = await contarEnviosDe(tx, { usuarioId, desde: new Date(agora.getTime() - HORA_MS) });
    if (enviados >= configuracao.limiteEmailsPorHora) throw new ErroMuitasRequisicoes();
  }

  /** O e-mail do convite, aguardado (com o tempo limite do adaptador), fora de qualquer transação. */
  async function enviarConvite(
    { nome, para, link }: { nome: string; para: string; link: string },
    usuarioId: string,
  ): Promise<boolean> {
    try {
      await email.enviar({ para, ...emailDeConvite({ nome, link, conviteDias: configuracao.conviteDias }) });
      return true;
    } catch {
      seguranca.registrar("email_falhou", { usuarioId });
      return false;
    }
  }

  /** O que muda o conjunto de Administradores precisa de outro Administrador ativo de pé, também sob a trava. */
  async function conferirQuemAge(tx: Parameters<typeof lerQuemAge>[0], por: string): Promise<void> {
    const quem = await lerQuemAge(tx, por);
    if (quem?.papel !== "admin" || quem.situacao !== "ativo") {
      throw nega("Só um Administrador ativo pode fazer isso.");
    }
  }

  /**
   * Nunca deixar o sistema sem Administrador ativo (RN10, CA3.8). Defesa em profundidade: pela API, esta checagem
   * não dispara, porque quem age já foi conferido como Administrador ativo (`conferirQuemAge`, sob a mesma trava) e
   * nunca age sobre si mesmo; ela fica para o dia em que outro caminho (um comando, uma regra nova) mudar isso.
   */
  async function exigirOutroAdministradorAtivo(
    tx: Parameters<typeof contarOutrosAdministradoresAtivos>[0],
    id: string,
  ) {
    if ((await contarOutrosAdministradoresAtivos(tx, id)) === 0) {
      throw nega("O sistema precisa de pelo menos um Administrador ativo.");
    }
  }

  function paraSaida(linha: LinhaDoUsuario, agora: Date, conviteVigente = false): UsuarioDaLista {
    return {
      id: linha.id,
      nome: linha.nome ?? "",
      email: linha.email ?? "",
      papel: linha.papel,
      situacao: situacaoDaLinha(linha, agora, conviteVigente),
      ultimoAcesso: linha.ultimoAcesso,
      criadoEm: linha.criadoEm,
    };
  }

  /** Uma linha de `atividade` da ação, na mesma transação, sem nome, e-mail, link nem senha. */
  const atividade = (
    tx: Parameters<typeof registrarAtividade>[0],
    { por, ip }: Quem,
    acao: string,
    alvoId: string,
    resumo?: Record<string, string | number | boolean | null>,
  ) =>
    registrarAtividade(tx, {
      usuarioId: por,
      acao,
      alvoTipo: "usuario",
      alvoId,
      ...(resumo && { resumo }),
      ip,
      agora: agoraDate(),
    });

  return {
    async convidar({ nome, email: bruto, papel, por, ip }) {
      const agora = agoraDate();
      let criado: { id: string; criadoEm: Date };
      let token: string;
      const emailNormalizado = bruto.trim().toLowerCase();
      try {
        ({ criado, token } = await banco.$transaction(async (tx) => {
          await travarEnviosDe(tx, por);
          await conferirTetoDeEmails(tx, { usuarioId: por, agora });
          const novo = await inserirConvidado(tx, {
            nome: nome.trim(),
            email: emailNormalizado,
            papel,
            convidadoPor: por,
            agora,
          });
          const emitido = await emitirToken(tx, {
            usuarioId: novo.id,
            tipo: "convite",
            validadeMs: configuracao.conviteDias * DIA_MS,
            agora,
          });
          await atividade(tx, { por, ip }, "convite_enviado", novo.id, { papel });
          await atividade(tx, { por, ip }, "convite_link_exibido", novo.id);
          return { criado: novo, token: emitido.token };
        }));
      } catch (erro) {
        const traduzido = traduzirErroDoBanco(erro);
        // O e-mail é o único campo único: o erro aponta o campo, para a tela mostrar no lugar certo (CA2.3).
        throw traduzido instanceof ErroDeConflito
          ? new ErroDeConflito({ email: "Já existe uma pessoa com este e-mail." })
          : traduzido;
      }
      const link = ligacoes.convite(token);
      const emailEnviado = await enviarConvite({ nome: nome.trim(), para: emailNormalizado, link }, criado.id);
      return {
        usuario: {
          id: criado.id,
          nome: nome.trim(),
          email: emailNormalizado,
          papel,
          situacao: "convite_pendente",
          ultimoAcesso: null,
          criadoEm: criado.criadoEm,
        },
        convite: { emailEnviado, link },
      };
    },

    async reenviarConvite({ id, por, ip }) {
      const agora = agoraDate();
      const { alvo, token } = await banco.$transaction(async (tx) => {
        await travarEnviosDe(tx, por);
        await conferirTetoDeEmails(tx, { usuarioId: por, agora });
        const linha = existente(await travarParaAcao(tx, id));
        if (linha.situacao !== "convidado") throw nega("Só quem ainda não aceitou o convite pode receber outro.");
        const emitido = await emitirToken(tx, {
          usuarioId: id,
          tipo: "convite",
          validadeMs: configuracao.conviteDias * DIA_MS,
          agora,
        });
        await atividade(tx, { por, ip }, "convite_reenviado", id);
        await atividade(tx, { por, ip }, "convite_link_exibido", id);
        return { alvo: linha, token: emitido.token };
      });
      const link = ligacoes.convite(token);
      const emailEnviado = await enviarConvite({ nome: alvo.nome ?? "", para: alvo.email ?? "", link }, id);
      return { convite: { emailEnviado, link } };
    },

    async listar({ pagina, situacao }) {
      const agora = agoraDate();
      const { itens, total } = await listarPagina(banco, {
        agora,
        limite: TAMANHO_DA_PAGINA,
        deslocamento: (pagina - 1) * TAMANHO_DA_PAGINA,
        situacao,
      });
      return { itens, total, pagina };
    },

    async editar({ id, por, nome, papel, ip }) {
      const agora = agoraDate();
      return banco.$transaction(async (tx) => {
        // Só mudar o papel mexe no conjunto de Administradores: só então a trava de administradores.
        if (papel !== undefined) {
          await travarAdministradores(tx);
          await conferirQuemAge(tx, por);
        }
        const linha = existente(await travarParaAcao(tx, id));
        if (papel === "editor" && linha.papel === "admin") {
          if (id === por) throw nega("Você não pode rebaixar a si mesmo.");
          if (linha.situacao === "ativo") await exigirOutroAdministradorAtivo(tx, id);
        }
        await atualizarNomeEPapel(tx, { id, ...(nome !== undefined && { nome }), ...(papel && { papel }) });
        const campos = [nome !== undefined && "nome", papel && "papel"].filter(Boolean).join(",");
        await atividade(tx, { por, ip }, "usuario_editado", id, { campos, ...(papel && { papel }) });
        const depois: LinhaDoUsuario = { ...linha, ...(nome !== undefined && { nome }), ...(papel && { papel }) };
        // Para quem ainda não aceitou, a situação mostrada depende de o convite ainda valer.
        const conviteVigente = linha.situacao === "convidado" && (await temConviteVigente(tx, { id, agora }));
        return { usuario: paraSaida(depois, agora, conviteVigente) };
      });
    },

    async desativar({ id, por, ip }) {
      const agora = agoraDate();
      return banco.$transaction(async (tx) => {
        await travarAdministradores(tx);
        await conferirQuemAge(tx, por);
        const linha = existente(await travarParaAcao(tx, id));
        if (id === por) throw nega("Você não pode desativar a si mesmo.");
        if (linha.situacao !== "ativo") throw nega("Só uma conta ativa pode ser desativada.");
        if (linha.papel === "admin") await exigirOutroAdministradorAtivo(tx, id);
        await atualizarSituacao(tx, { id, situacao: "desativado" });
        // Os links pendentes e todas as sessões caem na hora, na mesma transação.
        await invalidarTokensDoUsuario(tx, { usuarioId: id, agora });
        await revogarTodasAsSessoes(tx, id);
        await atividade(tx, { por, ip }, "usuario_desativado", id);
        return { usuario: paraSaida({ ...linha, situacao: "desativado", bloqueadoAte: null }, agora) };
      });
    },

    async reativar({ id, por, ip }) {
      const agora = agoraDate();
      return banco.$transaction(async (tx) => {
        const linha = existente(await travarParaAcao(tx, id));
        if (linha.situacao !== "desativado") throw nega("Só uma conta desativada pode ser reativada.");
        await atualizarSituacao(tx, { id, situacao: "ativo" });
        // Sessões antigas não ressuscitam: a pessoa entra de novo.
        await revogarTodasAsSessoes(tx, id);
        await atividade(tx, { por, ip }, "usuario_reativado", id);
        return { usuario: paraSaida({ ...linha, situacao: "ativo", bloqueadoAte: null }, agora) };
      });
    },

    async desbloquear({ id, por, enviarLinkDeSenha, ip }) {
      const agora = agoraDate();
      const { linha, token } = await banco.$transaction(async (tx) => {
        if (enviarLinkDeSenha) {
          // O link sai por e-mail: conta no teto de quem desbloqueia (trava de envios antes da linha).
          await travarEnviosDe(tx, por);
          await conferirTetoDeEmails(tx, { usuarioId: por, agora });
        }
        const alvo = existente(await travarParaAcao(tx, id));
        if (alvo.situacao !== "ativo") throw nega("Só uma conta ativa pode ser desbloqueada.");
        await zerarBloqueio(tx, id);
        const emitido = enviarLinkDeSenha
          ? await emitirToken(tx, {
              usuarioId: id,
              tipo: "redefinir_senha",
              validadeMs: configuracao.linkSenhaMin * MINUTO_MS,
              agora,
            })
          : null;
        await atividade(tx, { por, ip }, "usuario_desbloqueado", id, { comLink: enviarLinkDeSenha });
        if (emitido) await atividade(tx, { por, ip }, "link_de_senha_enviado", id);
        return { linha: alvo, token: emitido?.token ?? null };
      });
      if (token && linha.email && linha.nome) {
        const { email: para, nome } = linha;
        // O link vai só por e-mail (nunca na resposta), pela fila, depois de gravar.
        const aceito = filaDeEnvio.agendar("avisos", async () => {
          try {
            await email.enviar({
              para,
              ...emailDeRedefinicao({
                nome,
                link: ligacoes.redefinirSenha(token),
                minutos: configuracao.linkSenhaMin,
              }),
            });
          } catch {
            seguranca.registrar("email_falhou", { usuarioId: id });
          }
        });
        if (!aceito) seguranca.registrar("aviso_descartado", { usuarioId: id });
      }
      return { usuario: paraSaida({ ...linha, bloqueadoAte: null }, agora) };
    },

    async excluir({ id, por, confirmacao, ip }) {
      if (confirmacao !== "EXCLUIR") throw new ErroDeValidacao({ confirmacao: "Digite EXCLUIR para confirmar." });
      const agora = agoraDate();
      await banco.$transaction(async (tx) => {
        await travarAdministradores(tx);
        await conferirQuemAge(tx, por);
        const linha = existente(await travarParaAcao(tx, id));
        if (id === por) throw nega("Você não pode excluir a si mesmo.");
        if (linha.papel === "admin" && linha.situacao === "ativo") await exigirOutroAdministradorAtivo(tx, id);
        // Os links (com o e-mail novo de uma troca pendente) e as sessões somem; depois, nome, e-mail e senha.
        await apagarTokensDoUsuario(tx, id);
        await revogarTodasAsSessoes(tx, id);
        await marcarComoExcluido(tx, { id, agora });
        await atividade(tx, { por, ip }, "usuario_excluido", id);
      });
    },
  };
}

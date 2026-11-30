// Comandos de instalação `criar-admin` e `recuperar-admin`, a lógica (spec 002, T013; RN2, RN11, RN25; CA1.1,
// CA1.16, CA7.7; D26, D32). Os comandos (`src/cli/`) só leem os argumentos, montam as peças reais e imprimem
// o que este serviço devolve: aqui NUNCA sai link, token nem senha. O link só existe no e-mail. Se o e-mail não
// sai, o comando falha (sem mostrar o link) e rodá-lo de novo reenvia: a credencial não passa pelo desenvolvedor.
// Os dois gravam `atividade` sem pessoa (`usuario_id` nulo: é um comando de instalação), sem nome nem e-mail.
import type { ConfiguracaoDeAcesso } from "../../config/env.js";
import type { PrismaClient } from "../../generated/prisma/client.js";
import { traduzirErroDoBanco } from "../../shared/erros-do-banco.js";
import { ErroDeConflito } from "../../shared/erros.js";
import type { Relogio } from "../../shared/relogio.js";
import { registrarAtividade } from "../atividades/atividades.js";
import { emitirToken } from "../auth/tokens.js";
import type { EmailSender } from "../email/email.js";
import { emailDeConvite, emailDeRedefinicao, mascararEmail, type ligacoesDaAdmin } from "../email/modelos.js";
import { emailEmUso, gravarNome } from "../minha-conta/minha-conta.repositorio.js";
import { travarAdministradores, inserirConvidado, travarParaAcao } from "../usuarios/usuarios.repositorio.js";
import { buscarPorEmail, contarAdministradoresAtivos, convitesPendentesDeAdmin } from "./instalacao.repositorio.js";
import { emailAsciiValido, nomeValido } from "../usuarios/validacao.js";

const MINUTO_MS = 60 * 1000;
const DIA_MS = 24 * 60 * MINUTO_MS;

/** Erro com mensagem segura para a tela do comando (nunca link, token, senha nem o texto de um erro interno). */
export class ErroDeInstalacao extends Error {
  override readonly name = "ErroDeInstalacao";
}

export interface ServicoDeInstalacao {
  criarAdmin(pedido: {
    nome: string;
    email: string;
  }): Promise<{ situacao: "criado" | "reenviado"; emailMascarado: string }>;
  recuperarAdmin(pedido: { email: string }): Promise<{ emailMascarado: string }>;
}

export interface DependenciasDeInstalacao {
  banco: PrismaClient;
  relogio: Relogio;
  configuracao: ConfiguracaoDeAcesso;
  email: EmailSender;
  ligacoes: ReturnType<typeof ligacoesDaAdmin>;
}

export function criarServicoDeInstalacao({
  banco,
  relogio,
  configuracao,
  email,
  ligacoes,
}: DependenciasDeInstalacao): ServicoDeInstalacao {
  const agoraDate = () => new Date(relogio.agora());

  return {
    async criarAdmin({ nome, email: bruto }) {
      if (!nomeValido(nome)) {
        throw new ErroDeInstalacao("Nome inválido: de 1 a 120 caracteres, numa linha só, sem endereço de internet.");
      }
      if (!emailAsciiValido(bruto)) throw new ErroDeInstalacao("E-mail inválido: use só letras, números e . _ % + -.");
      const nomeLimpo = nome.trim();
      const endereco = bruto.trim().toLowerCase();
      const agora = agoraDate();

      let resultado: { id: string; situacao: "criado" | "reenviado"; token: string };
      try {
        resultado = await banco.$transaction(async (tx) => {
          // A mesma trava dos administradores: duas instalações ao mesmo tempo se enfileiram.
          await travarAdministradores(tx);
          if ((await contarAdministradoresAtivos(tx)) > 0)
            throw new ErroDeInstalacao("Já existe um Administrador ativo. Use o convite da administração.");

          const pendentes = await convitesPendentesDeAdmin(tx);
          const doMesmoEmail = pendentes.find((p) => p.email === endereco);
          if (pendentes.length > 0 && !doMesmoEmail) {
            throw new ErroDeInstalacao(
              "Já existe um convite pendente de Administrador para outro e-mail. Rode com o mesmo e-mail para reenviar.",
            );
          }

          let id: string;
          let situacao: "criado" | "reenviado";
          if (doMesmoEmail) {
            id = doMesmoEmail.id;
            situacao = "reenviado";
            await travarParaAcao(tx, id);
            // Antes de existir um Administrador, rodar de novo é o único jeito de corrigir o nome.
            await gravarNome(tx, { id, nome: nomeLimpo });
          } else {
            if (await emailEmUso(tx, endereco)) {
              throw new ErroDeInstalacao("Este e-mail já pertence a outra conta.");
            }
            ({ id } = await inserirConvidado(tx, {
              nome: nomeLimpo,
              email: endereco,
              papel: "admin",
              convidadoPor: null,
              agora,
            }));
            situacao = "criado";
          }
          // Link novo: o anterior (se havia) deixa de valer.
          const { token } = await emitirToken(tx, {
            usuarioId: id,
            tipo: "convite",
            validadeMs: configuracao.conviteDias * DIA_MS,
            agora,
          });
          await registrarAtividade(tx, {
            usuarioId: null,
            acao: "criar_admin_cli",
            alvoTipo: "usuario",
            alvoId: id,
            resumo: { reenvio: situacao === "reenviado" },
            agora,
          });
          return { id, situacao, token };
        });
      } catch (erro) {
        if (erro instanceof ErroDeInstalacao) throw erro;
        const traduzido = traduzirErroDoBanco(erro);
        if (traduzido instanceof ErroDeConflito) throw new ErroDeInstalacao("Este e-mail já pertence a outra conta.");
        throw traduzido;
      }

      try {
        await email.enviar({
          para: endereco,
          ...emailDeConvite({
            nome: nomeLimpo,
            link: ligacoes.convite(resultado.token),
            conviteDias: configuracao.conviteDias,
          }),
        });
      } catch {
        // Sem mostrar o link (D26): a conta ficou pendente e rodar o comando de novo reenvia o convite.
        throw new ErroDeInstalacao(
          "O e-mail do convite não saiu (serviço de e-mail fora do ar?). A conta ficou pendente: rode o comando de novo, com os mesmos dados, para reenviar.",
        );
      }
      return { situacao: resultado.situacao, emailMascarado: mascararEmail(endereco) };
    },

    async recuperarAdmin({ email: bruto }) {
      if (!emailAsciiValido(bruto)) throw new ErroDeInstalacao("E-mail inválido.");
      const endereco = bruto.trim().toLowerCase();
      const agora = agoraDate();

      const alvo = await banco.$transaction(async (tx) => {
        const pessoa = await buscarPorEmail(tx, endereco);
        if (pessoa?.papel !== "admin" || pessoa.situacao !== "ativo" || !pessoa.nome) {
          throw new ErroDeInstalacao("Não há Administrador ativo com esse e-mail.");
        }
        const travada = await travarParaAcao(tx, pessoa.id);
        if (travada?.situacao !== "ativo") throw new ErroDeInstalacao("Não há Administrador ativo com esse e-mail.");
        // Um link de redefinição (nunca uma senha): usá-lo também zera o bloqueio da conta.
        const { token } = await emitirToken(tx, {
          usuarioId: pessoa.id,
          tipo: "redefinir_senha",
          validadeMs: configuracao.linkSenhaMin * MINUTO_MS,
          agora,
        });
        await registrarAtividade(tx, {
          usuarioId: null,
          acao: "recuperar_admin_cli",
          alvoTipo: "usuario",
          alvoId: pessoa.id,
          agora,
        });
        return { nome: pessoa.nome, token };
      });

      try {
        await email.enviar({
          para: endereco,
          ...emailDeRedefinicao({
            nome: alvo.nome,
            link: ligacoes.redefinirSenha(alvo.token),
            minutos: configuracao.linkSenhaMin,
          }),
        });
      } catch {
        throw new ErroDeInstalacao(
          "O e-mail com o link de redefinição não saiu (serviço de e-mail fora do ar?). Rode o comando de novo.",
        );
      }
      return { emailMascarado: mascararEmail(endereco) };
    },
  };
}

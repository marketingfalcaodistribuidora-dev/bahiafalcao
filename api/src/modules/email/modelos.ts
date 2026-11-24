// Modelos de e-mail (spec 002, T005; RN19; CA2.11): texto puro; o nome da pessoa só no corpo,
// nunca no assunto, e sem quebra de linha nem caractere de controle (nada de cabeçalho extra);
// o token vai no fragmento do link (#token=), que não chega a servidor, log nem Referer; o e-mail
// novo só aparece mascarado nos avisos ao endereço antigo.
import type { Mensagem } from "./email.js";

type Modelo = Pick<Mensagem, "assunto" | "texto">;

/** Os links da administração, montados a partir de URL_DA_ADMIN. */
export function ligacoesDaAdmin(urlDaAdmin: string) {
  const base = urlDaAdmin.replace(/\/+$/, "");
  return {
    convite: (token: string) => `${base}/primeiro-acesso#token=${token}`,
    redefinirSenha: (token: string) => `${base}/redefinir-senha#token=${token}`,
    confirmarEmail: (token: string) => `${base}/confirmar-email#token=${token}`,
    esqueciSenha: () => `${base}/esqueci-senha`,
  };
}

/** "n***@exemplo.com"; sem arroba (ou sem nada antes dela), só "***". */
export function mascararEmail(email: string): string {
  const arroba = email.indexOf("@");
  if (arroba < 1) return "***";
  return `${email.slice(0, 1)}***${email.slice(arroba)}`;
}

/** Uma linha só: controles, quebras e caracteres de formato (inversão de direção, largura zero) viram um espaço. */
function limparNome(nome: string): string {
  return nome.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
}

function minutosPorExtenso(minutos: number): string {
  if (minutos % 60 === 0) {
    const horas = minutos / 60;
    return horas === 1 ? "1 hora" : `${String(horas)} horas`;
  }
  return minutos === 1 ? "1 minuto" : `${String(minutos)} minutos`;
}

const diasPorExtenso = (dias: number) => (dias === 1 ? "1 dia" : `${String(dias)} dias`);

const ASSINATURA = "Falcão Distribuidora\nEste e-mail é automático; não responda.";

function montar(assunto: string, nome: string, linhas: string[]): Modelo {
  return { assunto, texto: [`Olá, ${limparNome(nome)}.`, "", ...linhas, "", ASSINATURA, ""].join("\n") };
}

export function emailDeConvite({
  nome,
  link,
  conviteDias,
}: {
  nome: string;
  link: string;
  conviteDias: number;
}): Modelo {
  return montar("Seu convite para a administração do catálogo Falcão", nome, [
    "Você foi convidado para a administração do catálogo da Falcão Distribuidora.",
    "Para criar a sua senha e entrar, abra o link abaixo:",
    link,
    "",
    `Este link vale por ${diasPorExtenso(conviteDias)} e só pode ser usado uma vez.`,
    "Se você não esperava este convite, ignore este e-mail.",
  ]);
}

export function emailDeRedefinicao({ nome, link, minutos }: { nome: string; link: string; minutos: number }): Modelo {
  return montar("Redefinição de senha da administração Falcão", nome, [
    "Recebemos um pedido para redefinir a sua senha. Para escolher uma nova, abra o link abaixo:",
    link,
    "",
    `Este link vale por ${minutosPorExtenso(minutos)} e só pode ser usado uma vez.`,
    "Se não foi você, ignore este e-mail: a sua senha continua a mesma.",
  ]);
}

export function emailDeConfirmacaoDeEmail({
  nome,
  link,
  minutos,
}: {
  nome: string;
  link: string;
  minutos: number;
}): Modelo {
  return montar("Confirme o seu novo e-mail na administração Falcão", nome, [
    "Pediram para usar este endereço como o e-mail da sua conta. Para confirmar, abra o link abaixo:",
    link,
    "",
    `Este link vale por ${minutosPorExtenso(minutos)} e só pode ser usado uma vez.`,
    "Se não foi você, ignore este e-mail: nada será alterado.",
  ]);
}

export function emailDeSenhaAlterada({ nome, linkEsqueci }: { nome: string; linkEsqueci: string }): Modelo {
  return montar("Sua senha da administração Falcão foi alterada", nome, [
    "A senha da sua conta na administração do catálogo acabou de ser alterada.",
    "Se não foi você, peça já uma nova senha em:",
    linkEsqueci,
    "e avise um administrador.",
  ]);
}

export function emailDeContaBloqueada({
  nome,
  minutosDePausa,
  linkEsqueci,
}: {
  nome: string;
  minutosDePausa: number;
  linkEsqueci: string;
}): Modelo {
  return montar("Sua conta da administração Falcão foi bloqueada por um tempo", nome, [
    `Houve várias tentativas de entrar na sua conta com a senha errada. Por segurança, ela ficou bloqueada por ${minutosPorExtenso(minutosDePausa)}.`,
    "Se não foi você, troque a senha em:",
    linkEsqueci,
  ]);
}

export function emailDeTrocaPedida({
  nome,
  emailNovo,
  linkEsqueci,
}: {
  nome: string;
  emailNovo: string;
  linkEsqueci: string;
}): Modelo {
  return montar("Pediram para trocar o e-mail da sua conta Falcão", nome, [
    `Pediram para trocar o e-mail da sua conta para ${mascararEmail(emailNovo)}. A troca só vale depois que o novo endereço for confirmado.`,
    "Se não foi você, troque a sua senha agora em:",
    linkEsqueci,
  ]);
}

export function emailDeTrocaConfirmada({
  nome,
  emailNovo,
  linkEsqueci,
}: {
  nome: string;
  emailNovo: string;
  linkEsqueci: string;
}): Modelo {
  return montar("O e-mail da sua conta Falcão foi trocado", nome, [
    `O e-mail da sua conta agora é ${mascararEmail(emailNovo)}. Este endereço não recebe mais mensagens da conta.`,
    "Se não foi você, troque a sua senha agora em:",
    linkEsqueci,
    "e avise um administrador.",
  ]);
}

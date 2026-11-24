// Modelos de e-mail (spec 002, T005; RN19; CA2.11): texto puro, o nome nunca vai no assunto, o link
// leva o token no fragmento (#token=, que não vai para servidor, log nem Referer), o e-mail novo só
// aparece mascarado nos avisos ao endereço antigo.
import { describe, expect, it } from "vitest";
import {
  emailDeContaBloqueada,
  emailDeConfirmacaoDeEmail,
  emailDeConvite,
  emailDeRedefinicao,
  emailDeSenhaAlterada,
  emailDeTrocaConfirmada,
  emailDeTrocaPedida,
  ligacoesDaAdmin,
  mascararEmail,
} from "../../../../src/modules/email/modelos.js";

const URL_DA_ADMIN = "https://bahiafalcao.com.br/admin";
const ligacoes = ligacoesDaAdmin(URL_DA_ADMIN);

describe("ligacoesDaAdmin", () => {
  it("monta os links com o token no fragmento", () => {
    expect(ligacoes.convite("abc")).toBe("https://bahiafalcao.com.br/admin/primeiro-acesso#token=abc");
    expect(ligacoes.redefinirSenha("abc")).toBe("https://bahiafalcao.com.br/admin/redefinir-senha#token=abc");
    expect(ligacoes.confirmarEmail("abc")).toBe("https://bahiafalcao.com.br/admin/confirmar-email#token=abc");
    expect(ligacoes.esqueciSenha()).toBe("https://bahiafalcao.com.br/admin/esqueci-senha");
  });
});

describe("conteúdo de cada e-mail", () => {
  it("convite: diz a validade em dias, traz o link e cumprimenta pelo nome", () => {
    const { assunto, texto } = emailDeConvite({ nome: "Ana Souza", link: ligacoes.convite("abc"), conviteDias: 7 });

    expect(assunto).toBe("Seu convite para a administração do catálogo Falcão");
    expect(texto).toContain("Olá, Ana Souza.");
    expect(texto).toContain("7 dias");
    expect(texto).toContain("https://bahiafalcao.com.br/admin/primeiro-acesso#token=abc");
  });

  it.each([
    [60, "1 hora"],
    [120, "2 horas"],
    [30, "30 minutos"],
    [90, "90 minutos"],
    [1, "1 minuto"],
  ])("redefinição: o prazo de %s minutos aparece como %s", (minutos, dito) => {
    const { assunto, texto } = emailDeRedefinicao({ nome: "Ana", link: ligacoes.redefinirSenha("x"), minutos });

    expect(assunto).toBe("Redefinição de senha da administração Falcão");
    expect(texto).toContain(dito);
  });

  it("convite de 1 dia diz 1 dia, no singular", () => {
    expect(emailDeConvite({ nome: "Ana", link: "https://x/y", conviteDias: 1 }).texto).toContain("1 dia ");
  });

  it("confirmação de troca de e-mail traz o link e o prazo", () => {
    const { assunto, texto } = emailDeConfirmacaoDeEmail({
      nome: "Ana",
      link: ligacoes.confirmarEmail("abc"),
      minutos: 60,
    });

    expect(assunto).toBe("Confirme o seu novo e-mail na administração Falcão");
    expect(texto).toContain("1 hora");
    expect(texto).toContain("https://bahiafalcao.com.br/admin/confirmar-email#token=abc");
  });

  it("aviso de senha alterada leva ao 'esqueci a senha' para quem não foi o autor", () => {
    const { assunto, texto } = emailDeSenhaAlterada({ nome: "Ana", linkEsqueci: ligacoes.esqueciSenha() });

    expect(assunto).toBe("Sua senha da administração Falcão foi alterada");
    expect(texto).toContain("https://bahiafalcao.com.br/admin/esqueci-senha");
  });

  it("aviso de conta bloqueada diz por quanto tempo", () => {
    const { assunto, texto } = emailDeContaBloqueada({
      nome: "Ana",
      minutosDePausa: 15,
      linkEsqueci: ligacoes.esqueciSenha(),
    });

    expect(assunto).toBe("Sua conta da administração Falcão foi bloqueada por um tempo");
    expect(texto).toContain("15 minutos");
  });

  it("avisos ao endereço antigo mostram o e-mail novo só mascarado", () => {
    const pedida = emailDeTrocaPedida({
      nome: "Ana",
      emailNovo: "novo@exemplo.com",
      linkEsqueci: ligacoes.esqueciSenha(),
    });
    const confirmada = emailDeTrocaConfirmada({
      nome: "Ana",
      emailNovo: "novo@exemplo.com",
      linkEsqueci: ligacoes.esqueciSenha(),
    });

    expect(pedida.assunto).toBe("Pediram para trocar o e-mail da sua conta Falcão");
    expect(confirmada.assunto).toBe("O e-mail da sua conta Falcão foi trocado");
    for (const { texto } of [pedida, confirmada]) {
      expect(texto).toContain("n***@exemplo.com");
      expect(texto).not.toContain("novo@exemplo.com");
      expect(texto).toContain("https://bahiafalcao.com.br/admin/esqueci-senha");
    }
  });
});

describe("o nome da pessoa (CA2.11)", () => {
  const nome = "NOME-DE-TESTE";
  const todos = () => [
    emailDeConvite({ nome, link: "https://x/y", conviteDias: 7 }),
    emailDeRedefinicao({ nome, link: "https://x/y", minutos: 60 }),
    emailDeConfirmacaoDeEmail({ nome, link: "https://x/y", minutos: 60 }),
    emailDeSenhaAlterada({ nome, linkEsqueci: "https://x/y" }),
    emailDeContaBloqueada({ nome, minutosDePausa: 15, linkEsqueci: "https://x/y" }),
    emailDeTrocaPedida({ nome, emailNovo: "a@b.com", linkEsqueci: "https://x/y" }),
    emailDeTrocaConfirmada({ nome, emailNovo: "a@b.com", linkEsqueci: "https://x/y" }),
  ];

  it("nunca vai no assunto, e aparece no texto", () => {
    for (const { assunto, texto } of todos()) {
      expect(assunto).not.toContain(nome);
      expect(texto).toContain(nome);
    }
  });

  it("HTML no nome fica como texto puro, e quebra de linha vira espaço (nada de cabeçalho extra)", () => {
    const { assunto, texto } = emailDeConvite({
      nome: "Ana\r\nBcc: alguem@exemplo.com <b>oi</b>",
      link: "https://x/y",
      conviteDias: 7,
    });

    expect(texto).toContain("Olá, Ana Bcc: alguem@exemplo.com <b>oi</b>.");
    expect(texto).not.toContain("\r");
    expect(assunto).toBe("Seu convite para a administração do catálogo Falcão");
  });
});

describe("caracteres invisíveis no nome", () => {
  it("inversão de direção e largura zero não passam para o corpo do e-mail", () => {
    const { texto } = emailDeConvite({ nome: "Ana\u202E\u200B Souza\u2066", link: "https://x/y", conviteDias: 7 });

    expect(texto).toContain("Olá, Ana Souza.");
  });
});

describe("mascararEmail", () => {
  it.each([
    ["novo@exemplo.com", "n***@exemplo.com"],
    ["a@x.com", "a***@x.com"],
    ["sem-arroba", "***"],
  ])("%s vira %s", (email, mascarado) => {
    expect(mascararEmail(email)).toBe(mascarado);
  });
});

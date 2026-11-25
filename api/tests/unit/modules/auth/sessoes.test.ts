// Sessões, a parte sem banco (spec 002, T006; RN16, RN17; CA1.4, CA3.4, CA7.5, CA7.6): a validade
// (8 h sem uso, 30 dias sem uso no "Manter conectado", teto de 90 dias), os atributos do cookie, o
// leitor de navegador e sistema de lista fechada e o registro que limita a escrita do "último uso"
// a uma vez por minuto por sessão.
import { describe, expect, it, vi } from "vitest";
import {
  NOME_DO_COOKIE,
  RegistroDeUsoDaSessao,
  calcularValidade,
  lerAparelho,
  opcoesDoCookie,
  opcoesParaApagarOCookie,
  tocarSessao,
} from "../../../../src/modules/auth/sessoes.js";

const MINUTO = 60 * 1000;
const HORA = 60 * MINUTO;
const DIA = 24 * HORA;
const AGORA = new Date("2026-11-24T12:00:00Z");
const depois = (ms: number, base = AGORA) => new Date(base.getTime() + ms);
const configuracao = { inatividadeMin: 480, lembrarDias: 30, tetoDias: 90 };

describe("calcularValidade (CA1.4, CA3.4)", () => {
  it("sem 'Manter conectado': 8 horas sem uso", () => {
    const { expiraEm } = calcularValidade({ agora: AGORA, lembrar: false, configuracao });

    expect(expiraEm).toEqual(depois(8 * HORA));
  });

  it("com 'Manter conectado': 30 dias sem uso", () => {
    const { expiraEm } = calcularValidade({ agora: AGORA, lembrar: true, configuracao });

    expect(expiraEm).toEqual(depois(30 * DIA));
  });

  it("o teto de 90 dias nasce com a sessão", () => {
    const { limiteEm } = calcularValidade({ agora: AGORA, lembrar: false, configuracao });

    expect(limiteEm).toEqual(depois(90 * DIA));
  });

  it("renovar usa o mesmo teto e nunca passa dele: expira_em = min(agora + janela, limite)", () => {
    const limiteEm = depois(90 * DIA);

    const perto = calcularValidade({ agora: depois(80 * DIA), lembrar: true, configuracao, limiteEm });
    const longe = calcularValidade({ agora: depois(10 * DIA), lembrar: true, configuracao, limiteEm });

    expect(perto.expiraEm).toEqual(limiteEm);
    expect(perto.limiteEm).toEqual(limiteEm);
    expect(longe.expiraEm).toEqual(depois(40 * DIA));
  });

  it("depois do teto, a validade não passa do próprio teto (já vencida)", () => {
    const limiteEm = depois(90 * DIA);

    const { expiraEm } = calcularValidade({ agora: depois(91 * DIA), lembrar: false, configuracao, limiteEm });

    expect(expiraEm).toEqual(limiteEm);
  });
});

describe("cookie da sessão (CA7.6)", () => {
  it("usa o prefixo __Host-, que obriga Secure, Path=/ e nenhum Domain", () => {
    expect(NOME_DO_COOKIE).toBe("__Host-sessao");
  });

  it("sem 'Manter conectado' é cookie de sessão: sem Max-Age", () => {
    const opcoes = opcoesDoCookie({ lembrar: false, expiraEm: depois(8 * HORA), agora: AGORA });

    expect(opcoes).toEqual({ httpOnly: true, secure: true, sameSite: "lax", path: "/" });
  });

  it("com 'Manter conectado' o Max-Age é o tempo que resta, em segundos", () => {
    const opcoes = opcoesDoCookie({ lembrar: true, expiraEm: depois(30 * DIA), agora: AGORA });

    expect(opcoes).toEqual({ httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 30 * 24 * 3600 });
  });

  it("o Max-Age arredonda para cima e nunca é negativo", () => {
    const quase = opcoesDoCookie({ lembrar: true, expiraEm: depois(1500), agora: AGORA });
    const vencida = opcoesDoCookie({ lembrar: true, expiraEm: depois(-5000), agora: AGORA });

    expect(quase.maxAge).toBe(2);
    expect(vencida.maxAge).toBe(0);
  });

  it("para apagar, mantém os mesmos atributos (senão o navegador não acha o cookie) e zera a validade", () => {
    expect(opcoesParaApagarOCookie()).toEqual({
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      path: "/",
      maxAge: 0,
    });
  });
});

describe("lerAparelho: navegador e sistema de uma lista fechada (RN17)", () => {
  it.each([
    [
      "Chrome no Windows",
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
      { navegador: "Chrome", sistema: "Windows" },
    ],
    [
      "Edge (que também diz Chrome e Safari)",
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0",
      { navegador: "Edge", sistema: "Windows" },
    ],
    [
      "Firefox no Linux",
      "Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0",
      { navegador: "Firefox", sistema: "Linux" },
    ],
    [
      "Safari no Mac",
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
      { navegador: "Safari", sistema: "macOS" },
    ],
    [
      "Safari no iPhone (que também diz Mac OS X)",
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
      { navegador: "Safari", sistema: "iOS" },
    ],
    [
      "Chrome no Android",
      "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36",
      { navegador: "Chrome", sistema: "Android" },
    ],
    [
      "Opera",
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 OPR/115.0.0.0",
      { navegador: "Opera", sistema: "Windows" },
    ],
  ])("%s", (_nome, userAgent, esperado) => {
    expect(lerAparelho(userAgent)).toEqual(esperado);
  });

  it.each([undefined, "", "curl/8.4.0", "x".repeat(5000)])(
    "o que não se reconhece (ou falta) vira 'Outro', nunca o texto cru: %j",
    (userAgent) => {
      expect(lerAparelho(userAgent === undefined ? undefined : userAgent.slice(0, 60))).toEqual({
        navegador: "Outro",
        sistema: "Outro",
      });
    },
  );

  it("só devolve valores da lista fechada, mesmo com texto malicioso no cabeçalho", () => {
    const { navegador, sistema } = lerAparelho(
      "<script>alert(1)</script> Chrome/1 Windows NT 10.0'; DROP TABLE sessao;--",
    );

    expect(["Chrome", "Edge", "Firefox", "Opera", "Safari", "Outro"]).toContain(navegador);
    expect(["Windows", "macOS", "iOS", "Android", "Linux", "Outro"]).toContain(sistema);
  });
});

describe("RegistroDeUsoDaSessao: no máximo uma escrita por minuto por sessão (CA3.4)", () => {
  it("a primeira vez grava; dentro do minuto, não; passado o minuto, grava de novo", () => {
    const registro = new RegistroDeUsoDaSessao();

    expect(registro.deveGravar("s1", AGORA)).toBe(true);
    expect(registro.deveGravar("s1", depois(30_000))).toBe(false);
    expect(registro.deveGravar("s1", depois(59_999))).toBe(false);
    expect(registro.deveGravar("s1", depois(60_000))).toBe(true);
  });

  it("cada sessão tem o seu minuto", () => {
    const registro = new RegistroDeUsoDaSessao();

    expect(registro.deveGravar("s1", AGORA)).toBe(true);
    expect(registro.deveGravar("s2", AGORA)).toBe(true);
  });

  it("esquecer a sessão (logout, falha na escrita) libera a próxima escrita", () => {
    const registro = new RegistroDeUsoDaSessao();
    registro.deveGravar("s1", AGORA);

    registro.esquecer("s1");

    expect(registro.deveGravar("s1", depois(1000))).toBe(true);
  });

  it("tem tamanho máximo: com sessões demais, esquece as mais antigas em vez de crescer sem parar", () => {
    const registro = new RegistroDeUsoDaSessao({ maximo: 3 });
    for (const id of ["a", "b", "c", "d"]) registro.deveGravar(id, AGORA);

    expect(registro.tamanho).toBe(3);
    expect(registro.deveGravar("a", depois(1000))).toBe(true);
  });

  it("um relógio que anda para trás não trava a escrita para sempre", () => {
    const registro = new RegistroDeUsoDaSessao();
    registro.deveGravar("s1", AGORA);

    expect(registro.deveGravar("s1", depois(-10 * HORA))).toBe(true);
  });
});

describe("tocarSessao: falha de escrita não derruba nada e é tentada de novo", () => {
  const sessao = { id: "s1", lembrar: false, limiteEm: depois(90 * DIA) };

  it("grava o último uso e a nova validade", async () => {
    const update = vi.fn(() => Promise.resolve({}));
    const cliente = { sessao: { updateMany: update } } as never;

    await tocarSessao(cliente, new RegistroDeUsoDaSessao(), { sessao, agora: depois(5 * MINUTO), configuracao });

    expect(update).toHaveBeenCalledWith({
      where: { id: "s1" },
      data: { ultimoUso: depois(5 * MINUTO), expiraEm: depois(5 * MINUTO + 8 * HORA) },
    });
  });

  it("dentro do minuto não escreve", async () => {
    const update = vi.fn(() => Promise.resolve({}));
    const cliente = { sessao: { updateMany: update } } as never;
    const registro = new RegistroDeUsoDaSessao();

    await tocarSessao(cliente, registro, { sessao, agora: AGORA, configuracao });
    await tocarSessao(cliente, registro, { sessao, agora: depois(30_000), configuracao });

    expect(update).toHaveBeenCalledOnce();
  });

  it("se a escrita falha, não lança (promessa solta com .catch), avisa o chamador sem a mensagem do erro e libera nova tentativa", async () => {
    const update = vi
      .fn()
      .mockRejectedValueOnce(new Error("banco fora: postgresql://usuario:segredo@host"))
      .mockResolvedValue({});
    const cliente = { sessao: { updateMany: update } } as never;
    const registro = new RegistroDeUsoDaSessao();
    const aoFalhar = vi.fn();

    await expect(
      tocarSessao(cliente, registro, { sessao, agora: AGORA, configuracao, aoFalhar }),
    ).resolves.toBeUndefined();
    await tocarSessao(cliente, registro, { sessao, agora: depois(1000), configuracao, aoFalhar });

    expect(aoFalhar).toHaveBeenCalledOnce();
    expect(JSON.stringify(aoFalhar.mock.calls)).not.toContain("segredo");
    expect(update).toHaveBeenCalledTimes(2);
  });
});

describe("tocarSessao: avisa de forma síncrona quando vai renovar (o cookie do 'Manter conectado' acompanha)", () => {
  const sessao = { id: "s1", lembrar: true, limiteEm: depois(90 * DIA) };

  it("chama aoRenovar com a nova validade assim que decide escrever, antes de a escrita terminar", () => {
    const update = vi.fn(() => new Promise(() => undefined));
    const cliente = { sessao: { updateMany: update } } as never;
    const aoRenovar = vi.fn();

    void tocarSessao(cliente, new RegistroDeUsoDaSessao(), { sessao, agora: AGORA, configuracao, aoRenovar });

    expect(aoRenovar).toHaveBeenCalledExactlyOnceWith(depois(30 * DIA));
  });

  it("dentro do minuto não renova, então não chama aoRenovar", async () => {
    const cliente = { sessao: { updateMany: vi.fn(() => Promise.resolve({})) } } as never;
    const registro = new RegistroDeUsoDaSessao();
    const aoRenovar = vi.fn();

    await tocarSessao(cliente, registro, { sessao, agora: AGORA, configuracao, aoRenovar });
    await tocarSessao(cliente, registro, { sessao, agora: depois(30_000), configuracao, aoRenovar });

    expect(aoRenovar).toHaveBeenCalledOnce();
  });
});

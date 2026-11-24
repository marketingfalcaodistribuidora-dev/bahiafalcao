// Configuração da API (spec 000, T006): CA1.1, CA4.6 e CA4.7, e as regras do plano §3.
// Acesso e usuários (spec 002, T001): segredo, origens da administração, e-mail, prazos, bloqueio
// e limites (plano §4). Padrões: sessão 8 h / 30 dias / teto 90, convite 7 dias, links de 1 hora,
// bloqueio 5 em 15 min por 15 min, senha mínima 8 (D3, D21, D24, D28).
// Com qualquer variável faltando ou inválida, a API não sobe, e a mensagem diz o NOME da
// variável, nunca o valor (que pode ser uma senha). Na dúvida, o padrão é o mais fechado.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ErroDeConfiguracao, lerConfiguracao, VARIAVEIS_DA_API } from "../../../src/config/env.js";

// 32 bytes em base64, o formato do SEGREDO_DA_APLICACAO.
const SEGREDO = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1)).toString("base64");

const minimo = {
  NODE_ENV: "production",
  DATABASE_URL: "postgresql://api:senha-de-exemplo@127.0.0.1:5432/falcao",
  SEGREDO_DA_APLICACAO: SEGREDO,
  ORIGENS_DA_ADMIN: "https://bahiafalcao.com.br",
  URL_DA_ADMIN: "https://bahiafalcao.com.br/admin",
  EMAIL_PROVEDOR: "resend",
  RESEND_API_KEY: "chave-de-exemplo-do-resend",
};

/** O ambiente sem as variáveis dadas (para testar a falta de uma delas). */
const sem = (env: Record<string, string>, ...variaveis: string[]) =>
  Object.fromEntries(Object.entries(env).filter(([nome]) => !variaveis.includes(nome)));

/** O erro lançado por lerConfiguracao, para conferir a mensagem. */
function erroAoLer(env: Record<string, string | undefined>): ErroDeConfiguracao {
  try {
    lerConfiguracao(env);
  } catch (erro) {
    if (erro instanceof ErroDeConfiguracao) return erro;
    throw erro;
  }
  throw new Error("lerConfiguracao deveria ter recusado a configuração");
}

describe("configuração válida", () => {
  it("aceita o mínimo e usa os padrões mais fechados no resto", () => {
    expect(lerConfiguracao(minimo)).toEqual({
      ambiente: "production",
      urlDoBanco: minimo.DATABASE_URL,
      origensDoCors: [],
      proxiesConfiaveis: [],
      limiteGeralPorMinuto: 300,
      ipsForaDoLimite: [],
      docsHabilitado: false,
      nivelDoLog: "info",
      endereco: "127.0.0.1",
      porta: 3333,
      acesso: {
        segredo: SEGREDO,
        origensDaAdmin: ["https://bahiafalcao.com.br"],
        urlDaAdmin: "https://bahiafalcao.com.br/admin",
        senhaMinimo: 8,
        sessao: { inatividadeMin: 480, lembrarDias: 30, tetoDias: 90 },
        conviteDias: 7,
        linkSenhaMin: 60,
        linkEmailMin: 60,
        bloqueio: { tentativas: 5, janelaMin: 15, pausaMin: 15 },
        limiteAcessoPorIp: 20,
        limiteHashesPorSegundo: 10,
        limiteEmailsPorHora: 20,
      },
      email: {
        provedor: "resend",
        remetente: "nao-responda@bahiafalcao.com.br",
        resendApiKey: "chave-de-exemplo-do-resend",
        mailpitUrl: "http://127.0.0.1:8025",
      },
    });
  });

  it("lê listas separadas por vírgula, ignorando espaços", () => {
    const configuracao = lerConfiguracao({
      ...minimo,
      CORS_ORIGENS: "https://bahiafalcao.com.br, https://www.bahiafalcao.com.br",
      TRUST_PROXY: "10.0.0.1, 172.16.0.0/12, ::1",
    });

    expect(configuracao.origensDoCors).toEqual(["https://bahiafalcao.com.br", "https://www.bahiafalcao.com.br"]);
    expect(configuracao.proxiesConfiaveis).toEqual(["10.0.0.1", "172.16.0.0/12", "::1"]);
  });

  it("ignora variáveis que a API não conhece (ex.: as do docker-compose)", () => {
    expect(() => lerConfiguracao({ ...minimo, POSTGRES_SENHA: "x", PATH: "/usr/bin" })).not.toThrow();
  });
});

describe("configuração inválida: a API não sobe (CA1.1)", () => {
  it("recusa a falta das variáveis obrigatórias, citando cada uma", () => {
    const erro = erroAoLer({});

    expect(erro.variaveis).toEqual(["NODE_ENV", "DATABASE_URL", "SEGREDO_DA_APLICACAO", "URL_DA_ADMIN"]);
  });

  it("recusa NODE_ENV fora da lista", () => {
    expect(erroAoLer({ ...minimo, NODE_ENV: "producao" }).variaveis).toEqual(["NODE_ENV"]);
  });

  it("recusa DATABASE_URL que não é PostgreSQL", () => {
    expect(erroAoLer({ ...minimo, DATABASE_URL: "mysql://u:p@h/b" }).variaveis).toEqual(["DATABASE_URL"]);
  });

  it("a mensagem cita o nome da variável e nunca o valor", () => {
    const urlComSenha = "postgresql//api:SenhaSecreta123@h/b";

    const erro = erroAoLer({ ...minimo, DATABASE_URL: urlComSenha });

    expect(erro.message).toContain("DATABASE_URL");
    expect(erro.message).not.toContain("SenhaSecreta123");
  });

  it("recusa limite geral fora de 10 a 10000", () => {
    expect(erroAoLer({ ...minimo, LIMITE_GERAL_POR_MIN: "5" }).variaveis).toEqual(["LIMITE_GERAL_POR_MIN"]);
    expect(erroAoLer({ ...minimo, LIMITE_GERAL_POR_MIN: "abc" }).variaveis).toEqual(["LIMITE_GERAL_POR_MIN"]);
  });

  it("recusa nível de log desconhecido", () => {
    expect(erroAoLer({ ...minimo, LOG_NIVEL: "verbose" }).variaveis).toEqual(["LOG_NIVEL"]);
  });
});

describe("onde a API escuta", () => {
  it("lê o endereço e a porta", () => {
    const configuracao = lerConfiguracao({ ...minimo, ENDERECO: "0.0.0.0", PORTA: "8080" });

    expect(configuracao.endereco).toBe("0.0.0.0");
    expect(configuracao.porta).toBe(8080);
  });

  it("aceita a porta 0 (o sistema escolhe uma livre; usado nos testes)", () => {
    expect(lerConfiguracao({ ...minimo, PORTA: "0" }).porta).toBe(0);
  });

  it("recusa porta fora de 0 a 65535 e endereço que não é IP", () => {
    expect(erroAoLer({ ...minimo, PORTA: "70000" }).variaveis).toEqual(["PORTA"]);
    expect(erroAoLer({ ...minimo, ENDERECO: "localhost" }).variaveis).toEqual(["ENDERECO"]);
  });
});

describe("CORS (CA4.6)", () => {
  it.each(["*", "null", "http://bahiafalcao.com.br", "https://bahiafalcao.com.br/", "https://Bahiafalcao.com.br"])(
    "recusa a origem %s",
    (origem) => {
      expect(erroAoLer({ ...minimo, CORS_ORIGENS: origem }).variaveis).toEqual(["CORS_ORIGENS"]);
    },
  );

  it("aceita http://localhost só em desenvolvimento", () => {
    const local = { ...minimo, CORS_ORIGENS: "http://localhost:3000" };
    const emDesenvolvimento = { ...local, NODE_ENV: "development", ORIGENS_DA_ADMIN: "http://localhost:3000" };

    expect(lerConfiguracao(emDesenvolvimento).origensDoCors).toEqual(["http://localhost:3000"]);
    expect(erroAoLer({ ...local, NODE_ENV: "production" }).variaveis).toEqual(["CORS_ORIGENS"]);
    expect(erroAoLer({ ...local, NODE_ENV: "test" }).variaveis).toEqual(["CORS_ORIGENS"]);
  });
});

describe("proxy confiável (CA4.5)", () => {
  it.each(["true", "1", "2", "qualquer", "10.0.0.1/40"])("recusa TRUST_PROXY=%s", (valor) => {
    expect(erroAoLer({ ...minimo, TRUST_PROXY: valor }).variaveis).toEqual(["TRUST_PROXY"]);
  });

  // Uma faixa larga demais confiaria em quase toda a internet: qualquer um forjaria o IP.
  it.each(["0.0.0.0/0", "10.0.0.0/7", "::/0", "2001:db8::/31"])("recusa a faixa larga demais %s", (valor) => {
    expect(erroAoLer({ ...minimo, TRUST_PROXY: valor }).variaveis).toEqual(["TRUST_PROXY"]);
  });

  // O IPv4 também aparece dentro do IPv6 (::ffff:a.b.c.d): uma faixa IPv6 que cubra esse espaço
  // confia em todo IPv4. Ali, o mínimo é o equivalente ao /8 do IPv4 (/104).
  it.each(["::ffff:0:0/96", "::ffff:0.0.0.0/100", "::/32"])("recusa a faixa %s, que cobre IPv4 demais", (valor) => {
    expect(erroAoLer({ ...minimo, TRUST_PROXY: valor }).variaveis).toEqual(["TRUST_PROXY"]);
  });

  it.each(["::ffff:10.0.0.0/104", "::ffff:10.0.0.1"])("aceita o IPv4 mapeado %s, estreito o bastante", (valor) => {
    expect(lerConfiguracao({ ...minimo, TRUST_PROXY: valor }).proxiesConfiaveis).toEqual([valor]);
  });

  it.each(["10.0.0.0/8", "2001:db8::/32"])("aceita a faixa %s (no limite do permitido)", (valor) => {
    expect(lerConfiguracao({ ...minimo, TRUST_PROXY: valor }).proxiesConfiaveis).toEqual([valor]);
  });
});

describe("o que é proibido em produção (CA4.7 e D16)", () => {
  it("recusa IPs fora do limite em produção (só servem para medir performance)", () => {
    expect(erroAoLer({ ...minimo, LIMITE_IGNORAR_IPS: "127.0.0.1" }).variaveis).toEqual(["LIMITE_IGNORAR_IPS"]);
  });

  it("aceita IPs fora do limite fora de produção", () => {
    const desenvolvimento = { ...minimo, NODE_ENV: "development", LIMITE_IGNORAR_IPS: "127.0.0.1, ::1" };

    expect(lerConfiguracao(desenvolvimento).ipsForaDoLimite).toEqual(["127.0.0.1", "::1"]);
  });

  it("recusa /docs habilitado em produção (até a Fase 1 pô-lo atrás do login)", () => {
    expect(erroAoLer({ ...minimo, DOCS_HABILITADO: "true" }).variaveis).toEqual(["DOCS_HABILITADO"]);
  });
});

describe("acesso e usuários: segredo da aplicação (spec 002, plano §1 e §4)", () => {
  it.each([
    ["curto demais (menos de 32 bytes)", Buffer.alloc(16, 1).toString("base64")],
    ["de 32 bytes iguais (sem aleatoriedade)", Buffer.alloc(32, 1).toString("base64")],
    ["de poucos valores diferentes", Buffer.from(Array.from({ length: 48 }, (_, i) => i % 4)).toString("base64")],
    ["que não é base64", "COLOQUE_UM_SEGREDO_AQUI"],
    ["vazio", ""],
  ])("recusa o segredo %s, sem repetir o valor na mensagem", (_caso, segredo) => {
    const erro = erroAoLer({ ...minimo, SEGREDO_DA_APLICACAO: segredo });

    expect(erro.variaveis).toEqual(["SEGREDO_DA_APLICACAO"]);
    expect(segredo === "" || !erro.message.includes(segredo)).toBe(true);
  });

  it("aceita um segredo de 32 bytes ou mais em base64", () => {
    const longo = Buffer.from(Array.from({ length: 48 }, (_, i) => i + 1)).toString("base64");

    expect(lerConfiguracao({ ...minimo, SEGREDO_DA_APLICACAO: longo }).acesso.segredo).toBe(longo);
  });
});

describe("acesso e usuários: origens e endereço da administração (RN21)", () => {
  it("exige ORIGENS_DA_ADMIN fora de teste, e não em teste", () => {
    const semOrigens = sem(minimo, "ORIGENS_DA_ADMIN");

    expect(erroAoLer(semOrigens).variaveis).toEqual(["ORIGENS_DA_ADMIN"]);
    expect(erroAoLer({ ...semOrigens, NODE_ENV: "development" }).variaveis).toEqual(["ORIGENS_DA_ADMIN"]);
    expect(lerConfiguracao({ ...semOrigens, NODE_ENV: "test" }).acesso.origensDaAdmin).toEqual([]);
  });

  it.each(["http://bahiafalcao.com.br", "https://bahiafalcao.com.br/", "https://BAHIAFALCAO.com.br", "*"])(
    "recusa ORIGENS_DA_ADMIN que não é uma origem exata: %s",
    (origem) => {
      expect(erroAoLer({ ...minimo, ORIGENS_DA_ADMIN: origem }).variaveis).toEqual(["ORIGENS_DA_ADMIN"]);
    },
  );

  it("aceita http://localhost só em development", () => {
    const local = { ...minimo, ORIGENS_DA_ADMIN: "http://localhost:3000" };

    expect(lerConfiguracao({ ...local, NODE_ENV: "development" }).acesso.origensDaAdmin).toEqual([
      "http://localhost:3000",
    ]);
    expect(erroAoLer(local).variaveis).toEqual(["ORIGENS_DA_ADMIN"]);
  });

  it("recusa origem da administração fora de CORS_ORIGENS quando o CORS tem lista", () => {
    const configuracao = { ...minimo, CORS_ORIGENS: "https://www.bahiafalcao.com.br" };

    expect(erroAoLer(configuracao).variaveis).toEqual(["ORIGENS_DA_ADMIN"]);
    expect(
      lerConfiguracao({ ...configuracao, CORS_ORIGENS: "https://bahiafalcao.com.br, https://www.bahiafalcao.com.br" })
        .acesso.origensDaAdmin,
    ).toEqual(["https://bahiafalcao.com.br"]);
  });

  it("exige URL_DA_ADMIN https, sem barra no fim, sem consulta nem fragmento", () => {
    const semUrl = sem(minimo, "URL_DA_ADMIN");

    expect(erroAoLer(semUrl).variaveis).toEqual(["URL_DA_ADMIN"]);
    for (const url of [
      "http://bahiafalcao.com.br/admin",
      "https://bahiafalcao.com.br/admin/",
      "https://bahiafalcao.com.br/admin?x=1",
      "https://bahiafalcao.com.br/admin#token",
      "https://bahiafalcao.com.br/ad\tmin",
      "https://bahiafalcao.com.br/admin\n",
      "https://bahiafalcao.com.br/ admin",
      "admin",
    ]) {
      expect(erroAoLer({ ...minimo, URL_DA_ADMIN: url }).variaveis).toEqual(["URL_DA_ADMIN"]);
    }
  });

  it("aceita a URL da administração em http://localhost só em development", () => {
    const local = { ...minimo, URL_DA_ADMIN: "http://localhost:3000/admin" };
    const emDesenvolvimento = { ...local, NODE_ENV: "development", ORIGENS_DA_ADMIN: "http://localhost:3000" };

    expect(lerConfiguracao(emDesenvolvimento).acesso.urlDaAdmin).toBe("http://localhost:3000/admin");
    expect(erroAoLer(local).variaveis).toEqual(["URL_DA_ADMIN"]);
  });
});

describe("acesso e usuários: e-mail (RN19, R8)", () => {
  const semEmail = sem(minimo, "EMAIL_PROVEDOR", "RESEND_API_KEY");

  it("usa o Mailpit local e o remetente padrão fora de produção", () => {
    const configuracao = lerConfiguracao({ ...semEmail, NODE_ENV: "development" });

    expect(configuracao.email).toEqual({
      provedor: "mailpit",
      remetente: "nao-responda@bahiafalcao.com.br",
      mailpitUrl: "http://127.0.0.1:8025",
    });
  });

  it("recusa o Mailpit em produção, dado ou por omissão", () => {
    expect(erroAoLer({ ...semEmail }).variaveis).toEqual(["EMAIL_PROVEDOR"]);
    expect(erroAoLer({ ...semEmail, EMAIL_PROVEDOR: "mailpit" }).variaveis).toEqual(["EMAIL_PROVEDOR"]);
  });

  it("exige RESEND_API_KEY com o provedor resend", () => {
    const semChave = sem(minimo, "RESEND_API_KEY");

    expect(erroAoLer(semChave).variaveis).toEqual(["RESEND_API_KEY"]);
    expect(lerConfiguracao(minimo).email.resendApiKey).toBe("chave-de-exemplo-do-resend");
  });

  it("recusa um provedor desconhecido, um remetente inválido e uma URL do Mailpit inválida", () => {
    expect(erroAoLer({ ...minimo, EMAIL_PROVEDOR: "outro" }).variaveis).toEqual(["EMAIL_PROVEDOR"]);
    expect(erroAoLer({ ...minimo, EMAIL_REMETENTE: "sem-arroba" }).variaveis).toEqual(["EMAIL_REMETENTE"]);
    expect(erroAoLer({ ...minimo, MAILPIT_URL: "mailpit" }).variaveis).toEqual(["MAILPIT_URL"]);
  });

  it.each([
    "http://ana:segredo@127.0.0.1:8025",
    "http://127.0.0.1:8025\n",
    "http://127.0.0.1:\t8025",
    "http://127.0.0.1:8025/ x",
  ])("recusa a URL do Mailpit com usuário e senha ou com caractere escondido: %j", (url) => {
    expect(erroAoLer({ ...minimo, MAILPIT_URL: url }).variaveis).toEqual(["MAILPIT_URL"]);
  });

  it.each(["Fulano <a@b.com>", "a@b.com,c@d.com", '"x"@b.com', "x<y>@b.com", "a b@c.com", "a@b"])(
    "recusa o remetente %j (ele entra no campo From do provedor)",
    (remetente) => {
      expect(erroAoLer({ ...minimo, EMAIL_REMETENTE: remetente }).variaveis).toEqual(["EMAIL_REMETENTE"]);
    },
  );

  it("lê MAILPIT_AUTH (usuario:senha) e o entrega ao adaptador do Mailpit", () => {
    const local = { ...semEmail, NODE_ENV: "development", MAILPIT_AUTH: "ana:segredo" };

    expect(lerConfiguracao(local).email.mailpitAuth).toBe("ana:segredo");
    expect(lerConfiguracao({ ...semEmail, NODE_ENV: "development" }).email.mailpitAuth).toBeUndefined();
  });

  it("recusa MAILPIT_AUTH que não seja usuario:senha", () => {
    const local = { ...semEmail, NODE_ENV: "development" };

    expect(erroAoLer({ ...local, MAILPIT_AUTH: "sem-dois-pontos" }).variaveis).toEqual(["MAILPIT_AUTH"]);
    expect(erroAoLer({ ...local, MAILPIT_AUTH: ":sem-usuario" }).variaveis).toEqual(["MAILPIT_AUTH"]);
    expect(erroAoLer({ ...local, MAILPIT_AUTH: "sem-senha:" }).variaveis).toEqual(["MAILPIT_AUTH"]);
  });
});

describe("acesso e usuários: prazos, bloqueio e limites (D3, D21, D24, D28)", () => {
  it("lê os valores informados", () => {
    const configuracao = lerConfiguracao({
      ...minimo,
      SESSAO_INATIVIDADE_MIN: "120",
      SESSAO_LEMBRAR_DIAS: "14",
      SESSAO_TETO_DIAS: "30",
      CONVITE_DIAS: "3",
      LINK_SENHA_MIN: "30",
      LINK_EMAIL_MIN: "45",
      SENHA_MINIMO: "12",
      BLOQUEIO_TENTATIVAS: "3",
      BLOQUEIO_JANELA_MIN: "10",
      BLOQUEIO_PAUSA_MIN: "20",
      LIMITE_ACESSO_POR_IP: "50",
      LIMITE_HASHES_POR_SEGUNDO: "20",
      LIMITE_EMAILS_POR_HORA: "5",
    }).acesso;

    expect(configuracao).toMatchObject({
      senhaMinimo: 12,
      sessao: { inatividadeMin: 120, lembrarDias: 14, tetoDias: 30 },
      conviteDias: 3,
      linkSenhaMin: 30,
      linkEmailMin: 45,
      bloqueio: { tentativas: 3, janelaMin: 10, pausaMin: 20 },
      limiteAcessoPorIp: 50,
      limiteHashesPorSegundo: 20,
      limiteEmailsPorHora: 5,
    });
  });

  it.each([
    ["SENHA_MINIMO", "7"],
    ["SENHA_MINIMO", "65"],
    ["SESSAO_INATIVIDADE_MIN", "0"],
    ["SESSAO_INATIVIDADE_MIN", "1441"],
    ["SESSAO_LEMBRAR_DIAS", "0"],
    ["SESSAO_TETO_DIAS", "366"],
    ["CONVITE_DIAS", "abc"],
    ["CONVITE_DIAS", "31"],
    ["LINK_SENHA_MIN", "4"],
    ["LINK_EMAIL_MIN", "1441"],
    ["BLOQUEIO_TENTATIVAS", "2"],
    ["BLOQUEIO_TENTATIVAS", "21"],
    ["BLOQUEIO_JANELA_MIN", "0"],
    ["BLOQUEIO_PAUSA_MIN", "1441"],
    ["LIMITE_ACESSO_POR_IP", "4"],
    ["LIMITE_HASHES_POR_SEGUNDO", "7"],
    ["LIMITE_EMAILS_POR_HORA", "0"],
  ])("recusa %s=%s (fora do intervalo permitido)", (variavel, valor) => {
    expect(erroAoLer({ ...minimo, [variavel]: valor }).variaveis).toEqual([variavel]);
  });

  it('recusa "manter conectado" mais longo que o teto da sessão', () => {
    const erro = erroAoLer({ ...minimo, SESSAO_LEMBRAR_DIAS: "60", SESSAO_TETO_DIAS: "30" });

    expect(erro.variaveis).toEqual(["SESSAO_LEMBRAR_DIAS"]);
  });
});

describe("api/.env.example", () => {
  it("documenta todas as variáveis que a API lê", () => {
    const exemplo = readFileSync(new URL("../../../.env.example", import.meta.url), "utf8");
    const documentadas = [...exemplo.matchAll(/^([A-Z_]+)=/gm)].map((m) => m[1]);

    expect(documentadas).toEqual(expect.arrayContaining([...VARIAVEIS_DA_API]));
  });
});

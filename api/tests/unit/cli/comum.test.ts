// O esqueleto dos comandos de instalação (spec 002, T013 e T014): o código de saída (0 deu certo, 2 argumentos
// errados, 1 qualquer outra falha) e a saída SEGURA (a mensagem do erro de instalação ou de configuração; de um erro
// inesperado, só o nome, porque a mensagem pode trazer o endereço do banco ou um e-mail). Sem banco: a ação do
// teste não o consulta (o pool do pg só conecta na primeira consulta).
import { describe, expect, it } from "vitest";
import { executarComando, type Saida } from "../../../src/cli/comum.js";
import { ErroDeInstalacao } from "../../../src/modules/instalacao/servico.js";

const AMBIENTE = {
  NODE_ENV: "development",
  DATABASE_URL: "postgresql://api:senha-de-exemplo@127.0.0.1:1/falcao",
  SEGREDO_DA_APLICACAO: Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1)).toString("base64"),
  ORIGENS_DA_ADMIN: "http://localhost:3000",
  URL_DA_ADMIN: "http://localhost:3000/admin",
};

function saidaEmMemoria(): Saida & { normal: string[]; erro: string[] } {
  const normal: string[] = [];
  const erro: string[] = [];
  return {
    normal,
    erro,
    escrever: (texto) => normal.push(texto),
    escreverErro: (texto) => erro.push(texto),
  };
}

const comando = (
  argv: string[],
  acao: Parameters<typeof executarComando>[0]["acao"],
  ambiente: Record<string, string | undefined> = AMBIENTE,
) => {
  const saida = saidaEmMemoria();
  const codigo = executarComando({ argv, permitidos: ["email"], obrigatorios: ["email"], ambiente, saida, acao });
  return { saida, codigo };
};

describe("executarComando", () => {
  it("deu certo: código 0 e só o texto que a ação devolveu", async () => {
    const { saida, codigo } = comando(["--email", "a@exemplo.com"], (_servico, argumentos) =>
      Promise.resolve(`pronto para ${argumentos["email"] ?? ""}`),
    );

    expect(await codigo).toBe(0);
    expect(saida.normal).toEqual(["pronto para a@exemplo.com"]);
    expect(saida.erro).toEqual([]);
  });

  it("faltou argumento obrigatório: código 2, dizendo qual, sem rodar a ação", async () => {
    let rodou = false;
    const { saida, codigo } = comando([], () => {
      rodou = true;
      return Promise.resolve("");
    });

    expect(await codigo).toBe(2);
    expect(saida.erro).toEqual(["Faltou: --email."]);
    expect(rodou).toBe(false);
  });

  it("argumento desconhecido: código 2", async () => {
    const { saida, codigo } = comando(["--email", "a@exemplo.com", "--senha", "x"], () => Promise.resolve(""));

    expect(await codigo).toBe(2);
    expect(saida.erro).toHaveLength(1);
    expect(saida.erro.join("")).not.toContain("x@");
  });

  it("configuração inválida: código 1, com a mensagem da configuração (que nunca traz valores)", async () => {
    const { saida, codigo } = comando(["--email", "a@exemplo.com"], () => Promise.resolve(""), {});

    expect(await codigo).toBe(1);
    expect(saida.erro.join("")).toContain("DATABASE_URL");
  });

  it("erro de instalação: código 1, com a mensagem segura dele", async () => {
    const { saida, codigo } = comando(["--email", "a@exemplo.com"], () =>
      Promise.reject(new ErroDeInstalacao("Não há Administrador ativo com esse e-mail.")),
    );

    expect(await codigo).toBe(1);
    expect(saida.erro).toEqual(["Não há Administrador ativo com esse e-mail."]);
  });

  it("erro inesperado: código 1 e só o nome do erro, nunca a mensagem (endereço do banco, e-mail)", async () => {
    const { saida, codigo } = comando(["--email", "a@exemplo.com"], () =>
      Promise.reject(new TypeError("falhou em postgresql://api:senha@banco/falcao para a@exemplo.com")),
    );

    expect(await codigo).toBe(1);
    expect(saida.erro).toEqual(["Erro inesperado (TypeError)."]);
  });
});

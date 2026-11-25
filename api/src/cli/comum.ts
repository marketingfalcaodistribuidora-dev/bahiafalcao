// O esqueleto dos comandos de instalação (spec 002, T013): lê os argumentos, a configuração do ambiente e o
// banco, chama o serviço e imprime SÓ uma mensagem segura (nunca link, token, senha nem o texto de um erro
// interno, que pode trazer o endereço do banco). Devolve o código de saída: 0 deu certo, 2 argumentos errados,
// 1 qualquer outra falha.
import { ErroDeConfiguracao, lerConfiguracao } from "../config/env.js";
import { criarEmailDaConfiguracao } from "../modules/email/adaptador.js";
import { ligacoesDaAdmin } from "../modules/email/modelos.js";
import { ErroDeInstalacao, criarServicoDeInstalacao, type ServicoDeInstalacao } from "../modules/instalacao/servico.js";
import { criarBanco } from "../shared/banco.js";
import { relogioDoSistema } from "../shared/relogio.js";
import { ErroDeArgumentos, lerArgumentos } from "./argumentos.js";

export interface Saida {
  escrever(texto: string): void;
  escreverErro(texto: string): void;
}

const saidaDoProcesso: Saida = {
  escrever: (texto) => {
    process.stdout.write(`${texto}\n`);
  },
  escreverErro: (texto) => {
    process.stderr.write(`${texto}\n`);
  },
};

export async function executarComando({
  argv,
  permitidos,
  obrigatorios,
  ambiente = process.env,
  saida = saidaDoProcesso,
  acao,
}: {
  argv: readonly string[];
  permitidos: readonly string[];
  obrigatorios: readonly string[];
  ambiente?: Record<string, string | undefined>;
  saida?: Saida;
  acao: (servico: ServicoDeInstalacao, argumentos: Record<string, string>) => Promise<string>;
}): Promise<number> {
  let argumentos: Record<string, string>;
  try {
    argumentos = lerArgumentos(argv, permitidos);
    const faltando = obrigatorios.filter((nome) => !(nome in argumentos));
    if (faltando.length > 0) throw new ErroDeArgumentos(`Faltou: ${faltando.map((nome) => `--${nome}`).join(", ")}.`);
  } catch (erro) {
    saida.escreverErro(erro instanceof ErroDeArgumentos ? erro.message : "Argumentos inválidos.");
    return 2;
  }

  let banco: ReturnType<typeof criarBanco> | undefined;
  try {
    const configuracao = lerConfiguracao(ambiente);
    banco = criarBanco({ url: configuracao.urlDoBanco, conexoes: { publico: 1, administracao: 2 } });
    const servico = criarServicoDeInstalacao({
      banco: banco.administracao,
      relogio: relogioDoSistema,
      configuracao: configuracao.acesso,
      email: criarEmailDaConfiguracao(configuracao.email),
      ligacoes: ligacoesDaAdmin(configuracao.acesso.urlDaAdmin),
    });
    saida.escrever(await acao(servico, argumentos));
    return 0;
  } catch (erro) {
    if (erro instanceof ErroDeInstalacao || erro instanceof ErroDeConfiguracao) {
      saida.escreverErro(erro.message);
    } else {
      // Só o nome do erro: a mensagem pode ter o endereço do banco ou um e-mail.
      saida.escreverErro(`Erro inesperado (${erro instanceof Error ? erro.name : "desconhecido"}).`);
    }
    return 1;
  } finally {
    await banco?.fechar();
  }
}

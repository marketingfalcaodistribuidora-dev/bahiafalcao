// Limpeza periódica (spec 002, T015; plano §1 e §3; CA5.7; RN25; D22): contadores de e-mail desconhecido,
// sessões e links vencidos e atividades de mais de 12 meses, em lotes de 5.000 com uma pausa entre eles e um
// prazo total de 60 s. O que sobrar fica para a próxima. Os contadores vêm primeiro: são a tabela que cresce
// por ação de quem ataca. Falha (D35): cada tabela é independente, o rastro é o evento `limpeza_falhou` (sem a
// mensagem do erro, que pode trazer SQL) e nada é tentado de novo antes da próxima vez. Nada aqui rejeita.
import type { PrismaClient } from "../../generated/prisma/client.js";
import type { Relogio } from "../../shared/relogio.js";
import { HORA_MS } from "../../shared/tempo.js";
import type { LogDeSeguranca } from "../seguranca/seguranca.js";
import {
  apagarAtividadesAntigas,
  apagarSessoesVencidas,
  apagarTentativasVencidas,
  apagarTokensVencidos,
  estimarTentativas,
} from "./limpeza.repositorio.js";

const TAMANHO_DO_LOTE = 5_000;
const PAUSA_ENTRE_LOTES_MS = 100;
const PRAZO_TOTAL_MS = 60_000;
/** Acima disto, `tentativa_desconhecida` alerta e é limpa na hora. Nunca deixa de criar linha (CA7.3). */
const TETO_DE_TENTATIVAS = 200_000;
const TENTATIVAS_ENTRE_CONFERENCIAS = 1_000;
const INTERVALO_MS = HORA_MS;

export interface DependenciasDaLimpeza {
  banco: PrismaClient;
  relogio: Relogio;
  janelaDoBloqueioMin: number;
  seguranca: LogDeSeguranca;
  /** Espera entre lotes, injetada: nos testes não espera de verdade. */
  pausar: (ms: number) => Promise<void>;
}

/** Quantas linhas saíram de cada tabela. */
export interface ResultadoDaLimpeza {
  tentativas: number;
  sessoes: number;
  tokens: number;
  atividades: number;
  /** `false`: sobrou trabalho (o prazo acabou ou uma tabela falhou). */
  completa: boolean;
}

export interface Limpeza {
  /** Limpa as quatro tabelas, depois do que já estiver em andamento (uma por vez). */
  limpar(): Promise<ResultadoDaLimpeza>;
  /** Acima do teto, alerta e apaga já as tentativas vencidas. Devolve se passou do teto. */
  conferirTeto(): Promise<boolean>;
  /** O login conta aqui cada tentativa nova; a cada 1.000, o teto é conferido sem ninguém esperar. */
  contarTentativaNova(): void;
  /** Liga o gatilho de hora em hora, que não segura o processo aberto. */
  iniciar(): void;
  /** Desliga o gatilho e espera o lote em andamento; depois disso a limpeza não toca mais o banco. */
  parar(): Promise<void>;
}

type ApagarLote = (lote: { agora: Date; limite: number }) => Promise<number>;

export function criarLimpeza({
  banco,
  relogio,
  janelaDoBloqueioMin,
  seguranca,
  pausar,
}: DependenciasDaLimpeza): Limpeza {
  const lotesDe = {
    tentativas: (lote) => apagarTentativasVencidas(banco, { ...lote, janelaMin: janelaDoBloqueioMin }),
    sessoes: (lote) => apagarSessoesVencidas(banco, lote),
    tokens: (lote) => apagarTokensVencidos(banco, lote),
    atividades: (lote) => apagarAtividadesAntigas(banco, lote),
  } satisfies Record<string, ApagarLote>;

  let parada = false;
  let gatilho: NodeJS.Timeout | undefined;
  let tentativasNovas = 0;
  /** O fim do que está em andamento: cada limpeza e cada conferência espera a anterior. */
  let anterior: Promise<unknown> = Promise.resolve();

  function umaPorVez<T>(acao: () => Promise<T>): Promise<T> {
    const resultado = anterior.then(acao);
    // Só rejeitaria se o próprio log de segurança lançasse: este `catch` também cobre quem chama sem esperar (o
    // gatilho e a conferência do teto), para nem isso derrubar a API (D35).
    anterior = resultado.catch(() => undefined);
    return resultado;
  }

  async function apagarEmLotes(apagarLote: ApagarLote, inicio: number): Promise<{ total: number; acabou: boolean }> {
    const agora = new Date(inicio);
    let total = 0;
    try {
      while (!parada && relogio.agora() - inicio < PRAZO_TOTAL_MS) {
        const apagadas = await apagarLote({ agora, limite: TAMANHO_DO_LOTE });
        total += apagadas;
        if (apagadas < TAMANHO_DO_LOTE) return { total, acabou: true };
        await pausar(PAUSA_ENTRE_LOTES_MS);
      }
    } catch {
      seguranca.registrar("limpeza_falhou");
    }
    return { total, acabou: false };
  }

  async function limparTabelas(): Promise<ResultadoDaLimpeza> {
    const inicio = relogio.agora();
    const tentativas = await apagarEmLotes(lotesDe.tentativas, inicio);
    const sessoes = await apagarEmLotes(lotesDe.sessoes, inicio);
    const tokens = await apagarEmLotes(lotesDe.tokens, inicio);
    const atividades = await apagarEmLotes(lotesDe.atividades, inicio);
    return {
      tentativas: tentativas.total,
      sessoes: sessoes.total,
      tokens: tokens.total,
      atividades: atividades.total,
      completa: tentativas.acabou && sessoes.acabou && tokens.acabou && atividades.acabou,
    };
  }

  async function conferirTentativas(): Promise<boolean> {
    if (parada) return false;
    let quantidade: number;
    try {
      quantidade = await estimarTentativas(banco);
    } catch {
      seguranca.registrar("limpeza_falhou");
      return false;
    }
    if (quantidade <= TETO_DE_TENTATIVAS) return false;
    seguranca.registrar("tentativas_desconhecidas_acima_do_limite", { quantidade });
    await apagarEmLotes(lotesDe.tentativas, relogio.agora());
    return true;
  }

  const limpar = () => umaPorVez(limparTabelas);
  const conferirTeto = () => umaPorVez(conferirTentativas);

  return {
    limpar,
    conferirTeto,
    contarTentativaNova() {
      tentativasNovas += 1;
      if (tentativasNovas < TENTATIVAS_ENTRE_CONFERENCIAS) return;
      tentativasNovas = 0;
      void conferirTeto();
    },
    iniciar() {
      gatilho = setInterval(() => {
        void limpar();
      }, INTERVALO_MS);
      gatilho.unref();
    },
    async parar() {
      parada = true;
      clearInterval(gatilho);
      await anterior;
    },
  };
}

// Fila de hash (spec 002, T003; RN28; CA5.8). Calcular hash de senha é caro de propósito (~100 ms e
// 64 MiB); sem teto, um bando de IPs ocuparia todas as permissões e o login legítimo ficaria preso.
//
// - Uma permissão por hash, liberada num `finally` e nunca aninhada: quem precisa de dois hashes
//   (trocar senha) pega, solta e pega de novo.
// - Concorrência `max(1, min(2, CPUs − 1))`: com 1 CPU, 1 hash por vez; o pico de memória fica em
//   no máximo 2 × 64 MiB.
// - Fila curta (8 esperando) e com prazo (2 s). Passou disso: 503 `indisponivel` com Retry-After,
//   **sem rodar a tarefa**.
// - Teto global por segundo (balde de fichas): a rajada é o próprio teto (mínimo 8, para 5 logins
//   simultâneos passarem) e repõe na mesma taxa.
import { ErroIndisponivel } from "../../shared/erros.js";
import type { Relogio } from "../../shared/relogio.js";

export interface OpcoesDaFilaDeHash {
  /** Quantos hashes rodam ao mesmo tempo. */
  concorrencia: number;
  /** Teto global de hashes por segundo (também o tamanho da rajada). */
  hashesPorSegundo: number;
  relogio: Relogio;
  /** Quantos esperam a sua vez, no máximo (padrão 8). */
  maximoNaFila?: number;
  /** Quanto se espera pela vez, no máximo (padrão 2 s). */
  esperaMaximaMs?: number;
}

interface Espera {
  liberar: () => void;
  temporizador: NodeJS.Timeout;
}

/** Quantos hashes ao mesmo tempo para este número de CPUs. */
export const concorrenciaDeHash = (cpus: number) => Math.max(1, Math.min(2, cpus - 1));

const RETRY_AFTER_SEGUNDOS = 1;

export class FilaDeHash {
  private emExecucao = 0;
  private readonly esperando: Espera[] = [];
  private fichas: number;
  private ultimaReposicao: number;
  private readonly maximoNaFila: number;
  private readonly esperaMaximaMs: number;

  constructor(private readonly opcoes: OpcoesDaFilaDeHash) {
    this.maximoNaFila = opcoes.maximoNaFila ?? 8;
    this.esperaMaximaMs = opcoes.esperaMaximaMs ?? 2_000;
    this.fichas = opcoes.hashesPorSegundo;
    this.ultimaReposicao = opcoes.relogio.agora();
  }

  /**
   * Há vaga agora? Pergunta barata, SEM gastar ficha nem permissão: o login a faz antes de tocar no
   * banco, para o 503 sair sem custo (e sem reservar tentativa nem criar linha de e-mail desconhecido).
   * `executar` continua sendo o árbitro (outra requisição pode pegar a última vaga no meio).
   */
  haVaga(): boolean {
    this.reporFichas();
    if (this.fichas < 1) return false;
    return this.emExecucao < this.opcoes.concorrencia || this.esperando.length < this.maximoNaFila;
  }

  /** Roda a tarefa (um hash) quando houver permissão. Sem vaga, sem prazo ou sem ficha: 503. */
  async executar<T>(tarefa: () => Promise<T>): Promise<T> {
    this.reporFichas();
    if (this.fichas < 1) throw new ErroIndisponivel(RETRY_AFTER_SEGUNDOS);
    const haPermissao = this.emExecucao < this.opcoes.concorrencia;
    if (!haPermissao && this.esperando.length >= this.maximoNaFila) throw new ErroIndisponivel(RETRY_AFTER_SEGUNDOS);

    this.fichas -= 1;
    if (haPermissao) this.emExecucao += 1;
    else await this.esperarPelaVez();

    try {
      return await tarefa();
    } finally {
      this.soltar();
    }
  }

  /** Repõe as fichas do teto global na taxa de `hashesPorSegundo`, até a rajada. */
  private reporFichas(): void {
    const agora = this.opcoes.relogio.agora();
    // Relógio que anda para trás (ajuste de NTP) não pode consumir as fichas que restam.
    const reposicao = (Math.max(0, agora - this.ultimaReposicao) * this.opcoes.hashesPorSegundo) / 1_000;
    this.fichas = Math.min(this.opcoes.hashesPorSegundo, this.fichas + reposicao);
    this.ultimaReposicao = agora;
  }

  /** Quem sai passa a permissão direto para o primeiro da fila (sem a soltar); sem fila, solta. */
  private soltar(): void {
    const proximo = this.esperando.shift();
    if (!proximo) {
      this.emExecucao -= 1;
      return;
    }
    clearTimeout(proximo.temporizador);
    proximo.liberar();
  }

  private esperarPelaVez(): Promise<void> {
    return new Promise<void>((liberar, recusar) => {
      const espera: Espera = {
        liberar,
        temporizador: setTimeout(() => {
          const posicao = this.esperando.indexOf(espera);
          if (posicao >= 0) this.esperando.splice(posicao, 1);
          // Quem desistiu sem rodar devolve a ficha que tinha pegado.
          this.fichas = Math.min(this.opcoes.hashesPorSegundo, this.fichas + 1);
          recusar(new ErroIndisponivel(RETRY_AFTER_SEGUNDOS));
        }, this.esperaMaximaMs),
      };
      this.esperando.push(espera);
    });
  }
}

// Fila de tarefas em memória, com duas faixas (spec 002, T005; RN19; CA5.3, CA6.1, CA6.3).
// E-mails e avisos saem FORA da requisição. Duas faixas, para que uma enxurrada de "esqueci a
// senha" nunca segure um aviso de segurança: cada faixa tem o seu tamanho máximo e a vez
// alterna entre elas. Fila cheia descarta (e o descarte vai ao log amostrado, uma linha por
// intervalo por faixa, com a contagem acumulada). `esvaziar` espera até um prazo (desligamento).
export type Faixa = "avisos" | "esqueci";
type Tarefa = () => Promise<void>;

export interface OpcoesDaFila {
  /** Quantas tarefas rodam ao mesmo tempo. */
  concorrencia: number;
  /** Quantas tarefas esperam, no máximo, em cada faixa (as que já estão rodando não contam). */
  maximoPorFaixa: Record<Faixa, number>;
  /** Milissegundos, injetado para os testes. */
  relogio: () => number;
  /** Chamado no máximo uma vez por intervalo e faixa, com quantas foram descartadas desde a última. */
  aoDescartar?: (faixa: Faixa, descartadas: number) => void;
  aoFalhar?: (faixa: Faixa, erro: Error) => void;
  intervaloDoLogMs?: number;
}

class EstadoDaFaixa {
  readonly esperando: Tarefa[] = [];
  descartadas = 0;
  ultimoLog = -Infinity;
  constructor(readonly maximo: number) {}
}

export class FilaDeTarefas {
  private readonly avisos: EstadoDaFaixa;
  private readonly esqueci: EstadoDaFaixa;
  private readonly aguardando = new Set<() => void>();
  private ativas = 0;
  private fechada = false;
  private ultimaServida: Faixa = "esqueci";

  constructor(private readonly opcoes: OpcoesDaFila) {
    this.avisos = new EstadoDaFaixa(opcoes.maximoPorFaixa.avisos);
    this.esqueci = new EstadoDaFaixa(opcoes.maximoPorFaixa.esqueci);
  }

  private faixa(nome: Faixa): EstadoDaFaixa {
    return nome === "avisos" ? this.avisos : this.esqueci;
  }

  /** `true` se entrou na fila; `false` se foi descartada (faixa cheia ou fila fechada). */
  agendar(nome: Faixa, tarefa: Tarefa): boolean {
    if (this.fechada) return false;
    const faixa = this.faixa(nome);
    if (faixa.esperando.length >= faixa.maximo) {
      this.registrarDescarte(nome, faixa);
      return false;
    }
    faixa.esperando.push(tarefa);
    queueMicrotask(() => {
      this.bombear();
    });
    return true;
  }

  /** Não aceita mais nada; o que já está na fila continua. */
  fechar(): void {
    this.fechada = true;
  }

  /** `true` quando tudo terminou; `false` se o prazo acabou com trabalho sobrando. */
  esvaziar(prazoMs: number): Promise<boolean> {
    if (this.ociosa()) return Promise.resolve(true);
    return new Promise((resolver) => {
      const aviso = () => {
        if (!this.ociosa()) return;
        clearTimeout(timer);
        this.aguardando.delete(aviso);
        resolver(true);
      };
      const timer = setTimeout(() => {
        this.aguardando.delete(aviso);
        resolver(false);
      }, prazoMs);
      this.aguardando.add(aviso);
    });
  }

  private ociosa(): boolean {
    return this.ativas === 0 && this.avisos.esperando.length === 0 && this.esqueci.esperando.length === 0;
  }

  private registrarDescarte(nome: Faixa, faixa: EstadoDaFaixa): void {
    faixa.descartadas += 1;
    const agora = this.opcoes.relogio();
    if (agora - faixa.ultimoLog < (this.opcoes.intervaloDoLogMs ?? 60_000)) return;
    faixa.ultimoLog = agora;
    const quantas = faixa.descartadas;
    faixa.descartadas = 0;
    // O log não pode quebrar quem só estava agendando um aviso (dentro de uma requisição).
    try {
      this.opcoes.aoDescartar?.(nome, quantas);
    } catch {
      // nada a fazer: o descarte já foi contado
    }
  }

  /** Quem vai agora: a outra faixa, em relação à última servida, se ela tiver algo. */
  private proximaFaixa(): Faixa | null {
    const outra: Faixa = this.ultimaServida === "avisos" ? "esqueci" : "avisos";
    if (this.faixa(outra).esperando.length > 0) return outra;
    if (this.faixa(this.ultimaServida).esperando.length > 0) return this.ultimaServida;
    return null;
  }

  private bombear(): void {
    while (this.ativas < this.opcoes.concorrencia) {
      const nome = this.proximaFaixa();
      const tarefa = nome ? this.faixa(nome).esperando.shift() : undefined;
      if (!nome || !tarefa) return;
      this.ultimaServida = nome;
      this.ativas += 1;
      void this.rodar(nome, tarefa).catch(() => undefined);
    }
  }

  private async rodar(nome: Faixa, tarefa: Tarefa): Promise<void> {
    try {
      await tarefa();
    } catch (erro) {
      try {
        this.opcoes.aoFalhar?.(nome, erro instanceof Error ? erro : new Error(String(erro)));
      } catch {
        // um log com defeito não derruba a fila nem o processo
      }
    } finally {
      this.ativas -= 1;
      this.bombear();
      for (const aviso of [...this.aguardando]) aviso();
    }
  }
}

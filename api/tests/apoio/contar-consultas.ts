// Conta as consultas feitas ao banco (spec 000, CA8.3): base dos testes de N+1 das fases
// seguintes ("a lista de 24 produtos faz no máximo 3 consultas"). Soma os dois clientes.
// O banco precisa ter sido criado com registrarConsultas: true.
import type { Banco } from "../../src/shared/banco.js";

interface ClienteComEventos {
  $on(evento: "query", ouvinte: (evento: { query: string }) => void): void;
}

/**
 * `zerar()` recomeça a contagem: prepare os dados, zere e meça só a requisição do teste. `textos()` é o SQL de cada
 * consulta, sem os valores.
 */
export function contarConsultas(banco: Banco): { total(): number; textos(): string[]; zerar(): void } {
  let textos: string[] = [];
  for (const cliente of [banco.publico, banco.administracao]) {
    (cliente as unknown as ClienteComEventos).$on("query", ({ query }) => {
      textos.push(query);
    });
  }
  return {
    total: () => textos.length,
    textos: () => textos,
    zerar: () => {
      textos = [];
    },
  };
}

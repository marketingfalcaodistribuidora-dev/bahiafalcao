// Gera src/modules/auth/senhas-comuns.json a partir de uma lista pública de senhas (um texto, uma
// senha por linha). Roda com o node puro (que executa TypeScript).
//
// Uso (na raiz): node api/scripts/gerar-senhas-comuns.ts <lista-bruta.txt> [saida.json]
// Fonte da lista atual e licença: docs/dependencias.md ("Dados versionados").
import { readFileSync, writeFileSync } from "node:fs";
import { filtrarSenhasComuns } from "./senhas-comuns.ts";

const [entrada, saida = "api/src/modules/auth/senhas-comuns.json"] = process.argv.slice(2);
if (!entrada) {
  console.error("Uso: node api/scripts/gerar-senhas-comuns.ts <lista-bruta.txt> [saida.json]");
  process.exit(2);
}

const lista = filtrarSenhasComuns(readFileSync(entrada, "utf8").split("\n"));
writeFileSync(saida, `${JSON.stringify(lista)}\n`);
console.log(`gerar-senhas-comuns: ${String(lista.length)} senhas em ${saida}`);

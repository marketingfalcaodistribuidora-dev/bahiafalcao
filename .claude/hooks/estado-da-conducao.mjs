#!/usr/bin/env node
/**
 * SessionStart: mostra ao Claude o "Estado atual" da condução mais recente (specs/NNN-*\/conducao.md),
 * para a sessão nova (ou o contexto recém-compactado) saber onde o trabalho parou sem precisar perguntar.
 * Nunca bloqueia: se não houver diário ou algo falhar, não imprime nada.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MAXIMO_DE_LINHAS = 30;

try {
  const raiz = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const specs = join(raiz, "specs");
  if (!existsSync(specs)) process.exit(0);

  const diarios = readdirSync(specs, { withFileTypes: true })
    .filter((entrada) => entrada.isDirectory())
    .map((entrada) => join(specs, entrada.name, "conducao.md"))
    .filter((caminho) => existsSync(caminho))
    .map((caminho) => ({ caminho, alterado: statSync(caminho).mtimeMs }))
    .sort((a, b) => b.alterado - a.alterado);
  const maisRecente = diarios[0];
  if (!maisRecente) process.exit(0);

  const linhas = readFileSync(maisRecente.caminho, "utf8").split(/\r?\n/);
  const inicio = linhas.findIndex((linha) => /^##\s+Estado atual/.test(linha));
  if (inicio < 0) process.exit(0);
  const fim = linhas.findIndex((linha, i) => i > inicio && /^##\s/.test(linha));
  const estado = linhas
    .slice(inicio + 1, fim < 0 ? undefined : fim)
    .filter((linha) => linha.trim() !== "")
    .slice(0, MAXIMO_DE_LINHAS);
  if (estado.length === 0) process.exit(0);

  const relativo = maisRecente.caminho.slice(raiz.length + 1).replace(/\\/g, "/");
  process.stdout.write(
    [
      `Condução em andamento (${relativo}). Para continuar: /conduzir. Para só ver: /conduzir status.`,
      ...estado,
      "",
    ].join("\n"),
  );
} catch {
  // Sem diário legível, a sessão começa normalmente.
}
process.exit(0);

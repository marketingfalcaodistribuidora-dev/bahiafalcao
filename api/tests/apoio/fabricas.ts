// Fábricas de dados para os testes de integração (prompt §4.2): cada uma cria o que o teste precisa
// com valores válidos e deixa o teste dizer só o que importa para ele.
import type { Prisma, PrismaClient } from "../../src/generated/prisma/client.js";

type Cliente = PrismaClient | Prisma.TransactionClient;

let contador = 0;

/** A data do relógio fixo dos testes (24/11/2026, meio-dia em UTC). */
export const AGORA_DE_TESTE = new Date("2026-11-24T12:00:00Z");

const HASH_DE_SENHA_DE_TESTE =
  "$argon2id$v=19$m=65536,t=3,p=1$c2FsdGVzYWx0c2FsdHNhbHQ$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaGhhc2g";

/** Um usuário ativo, com e-mail único. Informe só o que o teste precisa mudar. */
export function criarUsuarioNoBanco(cliente: Cliente, ajustes: Partial<Prisma.UsuarioUncheckedCreateInput> = {}) {
  contador += 1;
  const situacao = ajustes.situacao ?? "ativo";
  return cliente.usuario.create({
    data: {
      nome: `Pessoa ${String(contador)}`,
      email: `pessoa${String(contador)}@exemplo.com`,
      senhaHash: situacao === "convidado" ? null : HASH_DE_SENHA_DE_TESTE,
      papel: "editor",
      situacao,
      criadoEm: AGORA_DE_TESTE,
      ...ajustes,
    },
  });
}

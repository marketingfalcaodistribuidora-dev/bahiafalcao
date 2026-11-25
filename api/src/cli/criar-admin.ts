// Comando `criar-admin` (spec 002, T013; RN2; CA1.1; D26): cria o primeiro Administrador com convite pendente
// e manda o e-mail de convite. O nome e o e-mail ficam FORA do repositório (que é público) e vêm só dos
// argumentos, na instalação. A saída nunca mostra o link nem uma senha; se o e-mail não sair, o comando falha e
// rodá-lo de novo reenvia o convite. Uso: npm run criar-admin -w api -- --nome "Fulano de Tal" --email fulano@exemplo.com
import { executarComando } from "./comum.js";

process.exitCode = await executarComando({
  argv: process.argv.slice(2),
  permitidos: ["nome", "email"],
  obrigatorios: ["nome", "email"],
  acao: async (servico, { nome = "", email = "" }) => {
    const { situacao, emailMascarado } = await servico.criarAdmin({ nome, email });
    return `Convite ${situacao === "criado" ? "enviado" : "reenviado"} para ${emailMascarado}. A pessoa cria a senha pelo link do e-mail.`;
  },
});

// Comando `recuperar-admin` (spec 002, T013; CA1.16; D32): manda um link de redefinição de senha (nunca uma
// senha) a um Administrador ativo que perdeu o acesso (conta bloqueada, senha esquecida). A ação fica registrada
// em `atividade`. Se o e-mail cadastrado foi perdido, a saída é a intervenção no banco (docs/aplicacao).
// Uso: npm run recuperar-admin -w api -- --email fulano@exemplo.com
import { executarComando } from "./comum.js";

process.exitCode = await executarComando({
  argv: process.argv.slice(2),
  permitidos: ["email"],
  obrigatorios: ["email"],
  acao: async (servico, { email = "" }) => {
    const { emailMascarado } = await servico.recuperarAdmin({ email });
    return `Link de redefinição de senha enviado para ${emailMascarado}.`;
  },
});

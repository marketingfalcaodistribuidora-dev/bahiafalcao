// Rotas de aceitar convite, esqueci a senha e redefinir senha pelo HTTP, com PostgreSQL real (spec 002,
// T010; RN14, RN21, RN22, RN26; CA1.2, CA1.6, CA2.1, CA2.5, CA5.2, CA5.3, CA6.2, CA7.2): a Origin, o
// formato do erro, a resposta igual do "esqueci" para quem existe e quem não existe, o limite por IP e o
// cookie da sessão aberta.
import { Writable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { montarApp } from "../../../src/app.js";
import { criarAutenticacao } from "../../../src/modules/auth/autenticacao.js";
import { FilaDeHash } from "../../../src/modules/auth/fila-de-hash.js";
import { criarHashFalso, gerarHash } from "../../../src/modules/auth/senha.js";
import { emitirToken } from "../../../src/modules/auth/tokens.js";
import { EmailDeMemoria } from "../../../src/modules/email/memoria.js";
import { criarBanco, type Banco } from "../../../src/shared/banco.js";
import { configuracaoDeTeste } from "../../unit/app/apoio-app.js";
import { criarBancoDoArquivo, type BancoDoArquivo } from "../../apoio/banco.js";
import { AGORA_DE_TESTE, criarUsuarioNoBanco } from "../../apoio/fabricas.js";

const SENHA = "Cavalo-Azul-7Lua";
const NOVA_SENHA = "Pinguim-Verde-9Sol";
const ORIGEM = "https://admin.exemplo.com.br";
const COM_ORIGEM = { origin: ORIGEM };
const ROTA = (nome: string) => `/api/admin/${nome}`;
const HORA = 60 * 60 * 1000;

let doArquivo: BancoDoArquivo;
let banco: Banco;
let app: FastifyInstance;
let email: EmailDeMemoria;
let hashDaSenha: string;
let linhasDoLog: string[];
const prisma = () => banco.administracao;

async function subirApp(limiteAcessoPorIp = 1000) {
  const base = configuracaoDeTeste();
  const configuracao = { ...base, acesso: { ...base.acesso, origensDaAdmin: [ORIGEM], limiteAcessoPorIp } };
  linhasDoLog = [];
  email = new EmailDeMemoria();
  const relogio = { agora: () => AGORA_DE_TESTE.getTime() };
  const novo = await montarApp({
    configuracao,
    destinoDoLog: new Writable({
      write(pedaco: Buffer, _codificacao, pronto) {
        linhasDoLog.push(pedaco.toString("utf8"));
        pronto();
      },
    }),
    relogio,
    verificarBanco: () => Promise.resolve(),
    autenticar: criarAutenticacao({ cliente: prisma(), configuracao: configuracao.acesso.sessao, relogio }),
    acesso: {
      banco: prisma(),
      email,
      filaDeHash: new FilaDeHash({ concorrencia: 2, hashesPorSegundo: 100, relogio }),
      hashFalso: await criarHashFalso(),
    },
  });
  await novo.ready();
  return novo;
}

beforeAll(async () => {
  doArquivo = await criarBancoDoArquivo();
  banco = criarBanco({ url: doArquivo.url, conexoes: { publico: 2, administracao: 5 } });
  hashDaSenha = await gerarHash(SENHA);
  app = await subirApp();
});
afterAll(async () => {
  await app.close();
  await banco.fechar();
  await doArquivo.apagar();
});
beforeEach(async () => {
  await app.close();
  app = await subirApp();
});

const ativo = () => criarUsuarioNoBanco(prisma(), { senhaHash: hashDaSenha });
const convidado = () => criarUsuarioNoBanco(prisma(), { situacao: "convidado" });
async function link(usuarioId: string, tipo: "convite" | "redefinir_senha") {
  const { token } = await prisma().$transaction((tx) =>
    emitirToken(tx, { usuarioId, tipo, validadeMs: HORA, agora: AGORA_DE_TESTE }),
  );
  return token;
}
const enviar = (rota: string, payload: Record<string, unknown>, headers: Record<string, string> = COM_ORIGEM) =>
  app.inject({ method: "POST", url: ROTA(rota), headers, payload });
const cookieDa = (resposta: { headers: Record<string, unknown> }) => {
  const bruto = resposta.headers["set-cookie"];
  return (Array.isArray(bruto) ? bruto : [bruto])[0] as string;
};

describe("POST /api/admin/aceitar-convite (CA1.2)", () => {
  it("200 com a pessoa e o token CSRF, cookie de sessão aberto; o link deixa de valer", async () => {
    const pessoa = await convidado();
    const token = await link(pessoa.id, "convite");

    const resposta = await enviar("aceitar-convite", { token, senha: SENHA });

    expect(resposta.statusCode).toBe(200);
    const corpo = resposta.json<{ usuario: Record<string, unknown>; csrfToken: string }>();
    expect(corpo.usuario).toMatchObject({ id: pessoa.id, situacao: "ativo" });
    expect(Object.keys(corpo.usuario).sort()).toEqual(
      ["criadoEm", "email", "id", "nome", "papel", "situacao", "ultimoAcesso"].sort(),
    );
    expect(corpo.csrfToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(resposta.body).not.toMatch(/senha|hash|argon2/i);
    const cookie = cookieDa(resposta);
    expect(cookie).toMatch(/^__Host-sessao=[A-Za-z0-9_-]{43}/);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/Secure/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    expect(cookie).not.toMatch(/Max-Age/i);
    const segunda = await enviar("aceitar-convite", { token, senha: SENHA });
    expect(segunda.statusCode).toBe(400);
    expect(segunda.json()).toMatchObject({ erro: "link_invalido" });
  });

  it("com 'Manter conectado' o Max-Age é de 30 dias", async () => {
    const pessoa = await convidado();
    const token = await link(pessoa.id, "convite");

    const resposta = await enviar("aceitar-convite", { token, senha: SENHA, manterConectado: true });

    expect(cookieDa(resposta)).toContain(`Max-Age=${String(30 * 24 * 3600)}`);
  });

  it("link inválido (de qualquer tipo): 400 link_invalido, sempre o mesmo corpo", async () => {
    const tokenDeOutroTipo = await link((await ativo()).id, "redefinir_senha");

    const inexistente = await enviar("aceitar-convite", { token: "A".repeat(43), senha: SENHA });
    const outroTipo = await enviar("aceitar-convite", { token: tokenDeOutroTipo, senha: SENHA });
    const lixo = await enviar("aceitar-convite", { token: "abc", senha: SENHA });

    for (const resposta of [inexistente, outroTipo, lixo]) {
      expect(resposta.statusCode).toBe(400);
      expect(resposta.json()).toMatchObject({ erro: "link_invalido" });
    }
    expect(outroTipo.body).toBe(inexistente.body);
    expect(lixo.body).toBe(inexistente.body);
    expect(inexistente.headers["set-cookie"]).toBeUndefined();
  });

  it("senha fraca: 400 validacao apontando o campo senha, e o link continua valendo (CA2.1, CA5.9)", async () => {
    const pessoa = await convidado();
    const token = await link(pessoa.id, "convite");

    const fraca = await enviar("aceitar-convite", { token, senha: "abc" });
    const boa = await enviar("aceitar-convite", { token, senha: SENHA });

    expect(fraca.statusCode).toBe(400);
    expect(fraca.json()).toMatchObject({ erro: "validacao", campos: { senha: expect.any(String) } });
    expect(boa.statusCode).toBe(200);
  });

  it("campos fora do contrato: 400 (corpo estrito, senha de até 128, token de até 64)", async () => {
    const extra = await enviar("aceitar-convite", { token: "A".repeat(43), senha: SENHA, papel: "admin" });
    const enorme = await enviar("aceitar-convite", { token: "A".repeat(43), senha: "a".repeat(129) });
    const tokenGigante = await enviar("aceitar-convite", { token: "A".repeat(65), senha: SENHA });
    const semNada = await enviar("aceitar-convite", {});

    for (const resposta of [extra, enorme, tokenGigante, semNada]) expect(resposta.statusCode).toBe(400);
    expect(enorme.json()).toMatchObject({ campos: { senha: expect.any(String) } });
  });

  it("sem Origin: 403 csrf_invalido, e o link não é gasto", async () => {
    const pessoa = await convidado();
    const token = await link(pessoa.id, "convite");

    const sem = await enviar("aceitar-convite", { token, senha: SENHA }, {});
    const com = await enviar("aceitar-convite", { token, senha: SENHA });

    expect(sem.statusCode).toBe(403);
    expect(sem.json()).toMatchObject({ erro: "csrf_invalido" });
    expect(com.statusCode).toBe(200);
  });
});

describe("POST /api/admin/redefinir-senha (CA1.6)", () => {
  it("200 e a pessoa entra direto, com a senha nova; o aviso de senha alterada sai depois", async () => {
    const pessoa = await ativo();
    const token = await link(pessoa.id, "redefinir_senha");

    const resposta = await enviar("redefinir-senha", { token, senha: NOVA_SENHA });
    await app.filasDeTarefas.esvaziar(5000);

    expect(resposta.statusCode).toBe(200);
    expect(resposta.json()).toMatchObject({ usuario: { id: pessoa.id } });
    expect(cookieDa(resposta)).toMatch(/^__Host-sessao=/);
    expect(email.enviadas.map((m) => m.assunto)).toEqual(["Sua senha da administração Falcão foi alterada"]);
    const entrar = await enviar("login", { email: pessoa.email, senha: NOVA_SENHA });
    expect(entrar.statusCode).toBe(200);
  });

  it("link usado, vencido ou inexistente: 400 link_invalido igual", async () => {
    const pessoa = await ativo();
    const token = await link(pessoa.id, "redefinir_senha");
    await enviar("redefinir-senha", { token, senha: NOVA_SENHA });

    const usado = await enviar("redefinir-senha", { token, senha: NOVA_SENHA });
    const inexistente = await enviar("redefinir-senha", { token: "B".repeat(43), senha: NOVA_SENHA });

    expect(usado.statusCode).toBe(400);
    expect(usado.body).toBe(inexistente.body);
  });
});

describe("POST /api/admin/esqueci-senha (CA5.2, CA6.2, CA7.2)", () => {
  it("202 com a MESMA resposta para e-mail que existe e que não existe", async () => {
    const pessoa = await ativo();

    const existe = await enviar("esqueci-senha", { email: pessoa.email });
    const naoExiste = await enviar("esqueci-senha", { email: "ninguem@exemplo.com" });

    expect(existe.statusCode).toBe(202);
    expect(naoExiste.statusCode).toBe(202);
    expect(naoExiste.body).toBe(existe.body);
    expect(existe.json()).toEqual({ mensagem: expect.any(String) });
    expect(existe.headers["set-cookie"]).toBeUndefined();
  });

  it("o link chega por e-mail só a quem existe, e usa o token do e-mail na redefinição", async () => {
    const pessoa = await ativo();

    await enviar("esqueci-senha", { email: pessoa.email });
    await enviar("esqueci-senha", { email: "ninguem@exemplo.com" });
    await app.filasDeTarefas.esvaziar(5000);

    expect(email.enviadas).toHaveLength(1);
    const token = /#token=([A-Za-z0-9_-]{43})/.exec(email.enviadas[0]?.texto ?? "")?.[1] ?? "";
    const redefinir = await enviar("redefinir-senha", { token, senha: NOVA_SENHA });
    expect(redefinir.statusCode).toBe(200);
  });

  it("e-mail vazio ou campo desconhecido: 400; sem Origin: 403", async () => {
    const vazio = await enviar("esqueci-senha", { email: "" });
    const extra = await enviar("esqueci-senha", { email: "a@b.com", x: 1 });
    const semOrigem = await enviar("esqueci-senha", { email: "a@b.com" }, {});

    expect(vazio.statusCode).toBe(400);
    expect(extra.statusCode).toBe(400);
    expect(semOrigem.statusCode).toBe(403);
  });

  it("acima do limite por IP: 429, antes de qualquer trabalho", async () => {
    await app.close();
    app = await subirApp(3);

    const respostas = [];
    for (let i = 0; i < 5; i++) respostas.push(await enviar("esqueci-senha", { email: `x${String(i)}@exemplo.com` }));

    expect(respostas.map((r) => r.statusCode)).toEqual([202, 202, 202, 429, 429]);
    expect(respostas[3]?.json()).toMatchObject({ erro: "muitas_requisicoes" });
  });

  it("o log nunca leva o e-mail, o link nem o token", async () => {
    const pessoa = await ativo();

    await enviar("esqueci-senha", { email: pessoa.email });
    await enviar("esqueci-senha", { email: "fantasma-do-log@exemplo.com" });
    await app.filasDeTarefas.esvaziar(5000);

    const log = linhasDoLog.join("");
    const token = /#token=([A-Za-z0-9_-]{43})/.exec(email.enviadas[0]?.texto ?? "")?.[1] ?? "token-que-nao-existe";
    for (const segredo of [pessoa.email ?? "x@", "fantasma-do-log", token]) expect(log).not.toContain(segredo);
  });
});

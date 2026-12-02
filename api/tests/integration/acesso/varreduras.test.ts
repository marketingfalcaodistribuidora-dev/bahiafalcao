// Varreduras de respostas e de logs (spec 002, T014; CA7.6, CA7.8, CA7.9; RN26, RN27): um roteiro que passa por
// TODAS as 20 rotas da fase pelo HTTP, com o PostgreSQL real, nos caminhos de sucesso e de erro (senha errada,
// link usado, e-mail repetido, corpo inválido, e-mail fora do ar...). Depois:
// - cada resposta: nenhum hash (de senha, de token ou de sessão), nenhum token de sessão, nenhum link fora do
//   lugar (o de convite só na resposta que o mostra ao Administrador; os de senha e de e-mail nunca), nenhum campo
//   interno, o usuário só com os sete campos da lista e `Cache-Control: no-store`;
// - o log inteiro (aplicação e segurança, que saem no mesmo destino): nenhuma senha, link, token, cookie, token
//   CSRF nem e-mail. O serviço de e-mail deste teste falha para um endereço com uma mensagem que repete o
//   endereço e o texto do e-mail (o pior caso de um adaptador descuidado): nada disso pode chegar ao log.
import type { InjectOptions, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashDoToken } from "../../../src/modules/auth/tokens.js";
import type { EmailSender, Mensagem } from "../../../src/modules/email/email.js";
import {
  BASE,
  NOVA_SENHA,
  ORIGEM,
  SENHA,
  montarAppDeAcesso,
  type AppDeAcesso,
  type SessaoDeTeste,
} from "../../apoio/app-de-acesso.js";
import { criarUsuarioNoBanco } from "../../apoio/fabricas.js";

const SENHA_ERRADA = "Errada-Na-Varredura-77";
const SENHA_FRACA = "fraquinha";
const TERCEIRA_SENHA = "Coruja-Branca-5Mar";
const CONVIDADA = "convidada.da.varredura@exemplo.com";
const SEM_EMAIL = "falha.da.varredura@exemplo.com";
const EMAIL_NOVO = "endereco.novo.da.varredura@exemplo.com";
const INEXISTENTE = "ninguem.da.varredura@exemplo.com";
const CAMPOS_DO_USUARIO = ["criadoEm", "email", "id", "nome", "papel", "situacao", "ultimoAcesso"];
const CAMPOS_INTERNOS = [
  "senhaHash",
  "senha_hash",
  "tentativasFalhas",
  "tentativas_falhas",
  "primeiraFalhaEm",
  "bloqueadoAte",
  "bloqueado_ate",
  "convidadoPor",
  "convidado_por",
  "excluidoEm",
  "tokenHash",
  "token_hash",
  "limiteEm",
  "usuarioId",
  "argon2",
];

/** E-mail em memória que falha para um endereço, com uma mensagem que repete o endereço e o texto. */
class EmailDaVarredura implements EmailSender {
  readonly enviadas: Mensagem[] = [];
  enviar(mensagem: Mensagem): Promise<void> {
    this.enviadas.push(mensagem);
    if (mensagem.para === SEM_EMAIL) {
      return Promise.reject(new Error(`falhou para ${mensagem.para}: ${mensagem.texto}`));
    }
    return Promise.resolve();
  }
}

let api: AppDeAcesso;
const email = new EmailDaVarredura();
const sessoes: SessaoDeTeste[] = [];
const linksDeConvite: string[] = [];
const prisma = () => api.banco.administracao;

const pedirComo = (
  sessao: SessaoDeTeste | null,
  method: "GET" | "POST" | "PUT" | "DELETE",
  url: string,
  payload?: object,
) =>
  api.chamar({
    method,
    url: `${BASE}${url}`,
    headers: sessao ? sessao.cabecalhos : { origin: ORIGEM },
    ...(payload !== undefined && { payload }),
  });

/** O token do último link que foi por e-mail para o endereço. */
async function linkPorEmail(para: string): Promise<string> {
  await api.app.filasDeTarefas.esvaziar(5000);
  const mensagem = email.enviadas.findLast((m) => m.para === para && m.texto.includes("#token="));
  return /#token=([A-Za-z0-9_-]{43})/.exec(mensagem?.texto ?? "")?.[1] ?? "";
}

async function entrar(endereco: string, senha: string): Promise<SessaoDeTeste> {
  const sessao = await api.entrar(endereco, senha);
  sessoes.push(sessao);
  return sessao;
}

/** O roteiro: as 20 rotas, com sucesso e com erro. */
async function percorrerTodasAsRotas() {
  const administrador = await criarUsuarioNoBanco(prisma(), { papel: "admin", senhaHash: api.hashDaSenha });
  const admin = await entrar(administrador.email ?? "", SENHA);
  await pedirComo(null, "POST", "/login", { email: administrador.email, senha: SENHA_ERRADA });
  await pedirComo(null, "POST", "/login", { email: INEXISTENTE, senha: SENHA_ERRADA });
  await pedirComo(null, "POST", "/login", { email: administrador.email, senha: SENHA, extra: 1 });
  await pedirComo(admin, "GET", "/minha-conta");
  await pedirComo(admin, "GET", "/minha-conta/sessoes");
  await pedirComo(admin, "GET", "/usuarios");
  await pedirComo(admin, "GET", "/usuarios?pagina=0");

  // Convidar (o link vem na resposta), repetir o e-mail (409), reenviar, convidar com o e-mail fora do ar.
  const convite = await pedirComo(admin, "POST", "/usuarios", { nome: "Convidada", email: CONVIDADA, papel: "editor" });
  const convidadaId = convite.json<{ usuario: { id: string } }>().usuario.id;
  await pedirComo(admin, "POST", "/usuarios", { nome: "De Novo", email: CONVIDADA, papel: "editor" });
  const reenvio = await pedirComo(admin, "POST", `/usuarios/${convidadaId}/reenviar-convite`);
  await pedirComo(admin, "POST", "/usuarios", { nome: "Sem E-mail", email: SEM_EMAIL, papel: "editor" });
  for (const resposta of [convite, reenvio]) {
    linksDeConvite.push(/#token=([A-Za-z0-9_-]{43})/.exec(resposta.body)?.[1] ?? "");
  }
  const conviteVivo = linksDeConvite[1] ?? "";

  // Aceitar: senha fraca (400), link antigo (400), certo (200), de novo (400).
  await pedirComo(null, "POST", "/aceitar-convite", { token: conviteVivo, senha: SENHA_FRACA });
  await pedirComo(null, "POST", "/aceitar-convite", { token: linksDeConvite[0], senha: NOVA_SENHA });
  const aceite = await pedirComo(null, "POST", "/aceitar-convite", { token: conviteVivo, senha: NOVA_SENHA });
  sessoes.push({
    usuarioId: convidadaId,
    email: CONVIDADA,
    cookie: /__Host-sessao=([^;]*)/.exec(String(aceite.headers["set-cookie"]))?.[1] ?? "",
    csrfToken: aceite.json<{ csrfToken: string }>().csrfToken,
    cabecalhos: {},
  });
  await pedirComo(null, "POST", "/aceitar-convite", { token: conviteVivo, senha: NOVA_SENHA });

  // Ações sobre a pessoa.
  await pedirComo(admin, "PUT", `/usuarios/${convidadaId}`, { nome: "Convidada Renomeada", papel: "editor" });
  await pedirComo(admin, "POST", `/usuarios/${convidadaId}/desativar`);
  await pedirComo(admin, "POST", `/usuarios/${convidadaId}/desativar`);
  await pedirComo(admin, "POST", `/usuarios/${convidadaId}/reativar`);
  await pedirComo(admin, "POST", `/usuarios/${convidadaId}/desbloquear`, { enviarLinkDeSenha: true });
  const linkDoDesbloqueio = await linkPorEmail(CONVIDADA);

  // Esqueci e redefinir (o link do desbloqueio também vale; o do "esqueci" é o mais novo).
  await pedirComo(null, "POST", "/esqueci-senha", { email: CONVIDADA });
  await pedirComo(null, "POST", "/esqueci-senha", { email: INEXISTENTE });
  const linkDoEsqueci = await linkPorEmail(CONVIDADA);
  await pedirComo(null, "POST", "/redefinir-senha", { token: linkDoEsqueci, senha: SENHA_FRACA });
  await pedirComo(null, "POST", "/redefinir-senha", { token: linkDoEsqueci, senha: TERCEIRA_SENHA });
  await pedirComo(null, "POST", "/redefinir-senha", { token: linkDoDesbloqueio, senha: TERCEIRA_SENHA });

  // Minha conta da convidada: nome, troca de e-mail (errada, certa), confirmação, senha (errada, certa), aparelhos.
  const convidada = await entrar(CONVIDADA, TERCEIRA_SENHA);
  await entrar(CONVIDADA, TERCEIRA_SENHA);
  await pedirComo(convidada, "PUT", "/minha-conta", { nome: "Nome Novo da Convidada" });
  await pedirComo(convidada, "PUT", "/minha-conta", { nome: "X", papel: "admin" });
  await pedirComo(convidada, "PUT", "/minha-conta", { emailNovo: EMAIL_NOVO, senhaAtual: SENHA_ERRADA });
  await pedirComo(convidada, "PUT", "/minha-conta", { emailNovo: EMAIL_NOVO, senhaAtual: TERCEIRA_SENHA });
  await pedirComo(convidada, "GET", "/minha-conta");
  const linkDoEmail = await linkPorEmail(EMAIL_NOVO);
  await pedirComo(convidada, "PUT", "/minha-conta/senha", { senhaAtual: SENHA_ERRADA, senhaNova: NOVA_SENHA });
  await pedirComo(convidada, "PUT", "/minha-conta/senha", { senhaAtual: TERCEIRA_SENHA, senhaNova: SENHA_FRACA });
  await pedirComo(null, "POST", "/confirmar-troca-email", { token: "A".repeat(43) });
  await pedirComo(convidada, "PUT", "/minha-conta", { emailNovo: EMAIL_NOVO, senhaAtual: TERCEIRA_SENHA });
  const linkDoEmailNovo = await linkPorEmail(EMAIL_NOVO);
  await pedirComo(null, "POST", "/confirmar-troca-email", { token: linkDoEmailNovo });
  await pedirComo(null, "POST", "/confirmar-troca-email", { token: linkDoEmailNovo });
  const deNovo = await entrar(EMAIL_NOVO, TERCEIRA_SENHA);
  await entrar(EMAIL_NOVO, TERCEIRA_SENHA);
  await pedirComo(deNovo, "PUT", "/minha-conta/senha", { senhaAtual: TERCEIRA_SENHA, senhaNova: NOVA_SENHA });
  const sessaoDaLista = (await pedirComo(deNovo, "GET", "/minha-conta/sessoes")).json<{ id: string }[]>()[0]?.id;
  await pedirComo(deNovo, "DELETE", "/minha-conta/sessoes");
  await pedirComo(deNovo, "DELETE", `/minha-conta/sessoes/00000000-0000-4000-8000-000000000000`);
  await pedirComo(deNovo, "DELETE", `/minha-conta/sessoes/${sessaoDaLista ?? ""}`);

  // Erros de forma: corpo grande, JSON quebrado, rota que não existe, sem sessão, papel que não alcança.
  await pedirComo(admin, "PUT", "/minha-conta", { nome: "a".repeat(11 * 1024) });
  await api.chamar({
    method: "POST",
    url: `${BASE}/login`,
    headers: { origin: ORIGEM, "content-type": "application/json" },
    payload: `{"email":"${INEXISTENTE}","senha":`,
  });
  await api.chamar({ method: "GET", url: `${BASE}/nao-existe?token=${linkDoEmail}` });
  await pedirComo(null, "GET", "/minha-conta");
  const editor = await api.entrarComo("editor");
  sessoes.push(editor);
  await pedirComo(editor, "GET", "/usuarios");

  // Excluir (com a confirmação errada e certa), e sair.
  const outra = await criarUsuarioNoBanco(prisma(), { senhaHash: api.hashDaSenha });
  await pedirComo(admin, "DELETE", `/usuarios/${outra.id}`, { confirmacao: "excluir" });
  await pedirComo(admin, "DELETE", `/usuarios/${outra.id}`, { confirmacao: "EXCLUIR" });
  await pedirComo(admin, "POST", "/logout");
  await api.app.filasDeTarefas.esvaziar(5000);

  return { linksDeSenhaEEmail: [linkDoDesbloqueio, linkDoEsqueci, linkDoEmail, linkDoEmailNovo] };
}

let linksDeSenhaEEmail: string[] = [];
beforeAll(async () => {
  api = await montarAppDeAcesso({ email });
  ({ linksDeSenhaEEmail } = await percorrerTodasAsRotas());
}, 120_000);
afterAll(() => api.fechar());

/** O endereço pedido, sem a consulta (os pedidos deste teste usam sempre texto). */
const enderecoDe = (pedido: InjectOptions) => (typeof pedido.url === "string" ? pedido.url : "").split("?")[0] ?? "";
const rotaDe = ({ pedido }: { pedido: InjectOptions }) => `${pedido.method ?? ""} ${enderecoDe(pedido)}`;

/** Os objetos de usuário de uma resposta: `usuario` e os `itens` da lista. */
function usuariosDe(resposta: LightMyRequestResponse): Record<string, unknown>[] {
  const corpo: { usuario?: Record<string, unknown>; itens?: unknown } = resposta.body ? resposta.json() : {};
  return [...(corpo.usuario ? [corpo.usuario] : []), ...(Array.isArray(corpo.itens) ? corpo.itens : [])] as Record<
    string,
    unknown
  >[];
}

describe("o roteiro", () => {
  it("passou pelas 20 rotas da fase, com sucesso e com erro", () => {
    const moldes = new Set(
      api.respostas.map(({ pedido }) =>
        `${pedido.method ?? ""} ${enderecoDe(pedido)}`.replace(
          /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g,
          ":id",
        ),
      ),
    );
    const rotasDaFase = api.app.rotasDaApi
      .filter((rota) => rota.url.startsWith(BASE))
      .map((rota) => `${rota.metodo} ${rota.url}`);
    const status = new Set(api.respostas.map(({ resposta }) => resposta.statusCode));

    expect(rotasDaFase).toHaveLength(20);
    expect(rotasDaFase.filter((rota) => !moldes.has(rota))).toEqual([]);
    for (const esperado of [200, 201, 202, 204, 400, 401, 403, 404, 409, 413]) expect(status).toContain(esperado);
    expect(linksDeSenhaEEmail.every((link) => /^[A-Za-z0-9_-]{43}$/.test(link))).toBe(true);
  });
});

describe("varredura das respostas (CA7.8, CA7.6)", () => {
  it("nenhuma resposta traz hash de senha, hash de token ou de sessão, nem token de sessão", async () => {
    const hashesDoBanco = [
      ...(await prisma().token.findMany({ select: { hash: true } })).map((linha) => linha.hash),
      ...(await prisma().sessao.findMany({ select: { tokenHash: true } })).map((linha) => linha.tokenHash),
    ];
    const segredos = [
      ...hashesDoBanco,
      ...sessoes.map((sessao) => sessao.cookie),
      ...sessoes.map((sessao) => hashDoToken(sessao.cookie)),
      ...[...linksDeSenhaEEmail, ...linksDeConvite].map((link) => hashDoToken(link)),
      "$argon2",
    ];

    const vazamentos = api.respostas.flatMap(({ pedido, resposta }) =>
      segredos.filter((segredo) => resposta.body.includes(segredo)).map(() => rotaDe({ pedido })),
    );

    expect(hashesDoBanco.length).toBeGreaterThan(5);
    expect(vazamentos).toEqual([]);
  });

  it("os links de senha e de troca de e-mail nunca aparecem numa resposta; o de convite, só na que o mostra", () => {
    const comLinkDeSenhaOuEmail = api.respostas.filter(({ resposta }) =>
      linksDeSenhaEEmail.some((link) => resposta.body.includes(link)),
    );
    const comLinkDeConvite = api.respostas
      .filter(({ resposta }) => linksDeConvite.some((link) => resposta.body.includes(link)))
      .map(rotaDe);

    expect(comLinkDeSenhaOuEmail).toEqual([]);
    expect(comLinkDeConvite).toEqual(["POST /api/admin/usuarios", expect.stringMatching(/reenviar-convite$/)]);
  });

  it("nenhuma resposta traz campo interno, e o usuário só tem os sete campos da lista", () => {
    const comCampoInterno = api.respostas
      .filter(({ resposta }) => CAMPOS_INTERNOS.some((campo) => resposta.body.includes(campo)))
      .map(rotaDe);
    const usuarios = api.respostas.flatMap(({ resposta }) => usuariosDe(resposta));

    expect(comCampoInterno).toEqual([]);
    expect(usuarios.length).toBeGreaterThan(10);
    for (const usuario of usuarios) expect(Object.keys(usuario).sort()).toEqual(CAMPOS_DO_USUARIO);
  });

  it("toda resposta sai com Cache-Control: no-store", () => {
    const semNoStore = api.respostas
      .filter(({ resposta }) => resposta.headers["cache-control"] !== "no-store")
      .map(rotaDe);

    expect(semNoStore).toEqual([]);
  });
});

describe("varredura dos logs (CA7.9)", () => {
  it("o log tem as linhas da aplicação e as de segurança, inclusive a falha de e-mail", () => {
    expect(api.log()).toContain('"canal":"seguranca"');
    expect(api.log()).toContain('"evento":"email_falhou"');
    expect(api.log()).toContain('"evento":"senha_atual_incorreta"');
    expect(api.log()).toContain("incoming request");
  });

  it("nenhum log traz senha, link, token, cookie, token CSRF nem e-mail", async () => {
    const emailsDoBanco = (await prisma().usuario.findMany({ select: { email: true } }))
      .map((linha) => linha.email)
      .filter((endereco): endereco is string => endereco !== null);
    const segredos = [
      SENHA,
      NOVA_SENHA,
      TERCEIRA_SENHA,
      SENHA_ERRADA,
      SENHA_FRACA,
      ...linksDeConvite,
      ...linksDeSenhaEEmail,
      ...sessoes.map((sessao) => sessao.cookie),
      ...sessoes.map((sessao) => sessao.csrfToken),
      ...emailsDoBanco,
      CONVIDADA,
      SEM_EMAIL,
      EMAIL_NOVO,
      INEXISTENTE,
      "#token=",
      "__Host-sessao",
      "$argon2",
    ];

    const achados = segredos.filter((segredo) => api.log().includes(segredo));

    expect(emailsDoBanco.length).toBeGreaterThan(3);
    expect(achados).toEqual([]);
  });
});

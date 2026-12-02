// A API inteira com o acesso ligado, contra o PostgreSQL real do arquivo de teste (spec 002, T014): a matriz de
// autorização, as varreduras de respostas e de logs, a entrada e os limites. Login de verdade (hash real),
// relógio controlado pelo teste, e-mail em memória, log guardado em memória e os hashes contados.
import { Writable } from "node:stream";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import { montarApp } from "../../src/app.js";
import type { Configuracao } from "../../src/config/env.js";
import { criarAutenticacao } from "../../src/modules/auth/autenticacao.js";
import { FilaDeHash } from "../../src/modules/auth/fila-de-hash.js";
import { criarHashFalso, gerarHash } from "../../src/modules/auth/senha.js";
import type { EmailSender } from "../../src/modules/email/email.js";
import { EmailDeMemoria } from "../../src/modules/email/memoria.js";
import { criarBanco, type Banco } from "../../src/shared/banco.js";
import { configuracaoDeTeste } from "../unit/app/apoio-app.js";
import { criarBancoDoArquivo, type BancoDoArquivo } from "./banco.js";
import { AGORA_DE_TESTE, criarUsuarioNoBanco } from "./fabricas.js";

export const SENHA = "Cavalo-Azul-7Lua";
export const NOVA_SENHA = "Pinguim-Verde-9Sol";
export const ORIGEM = "https://admin.exemplo.com.br";
export const BASE = "/api/admin";

/** Uma sessão aberta pelo login de verdade: o cookie, o token CSRF e os cabeçalhos de uma escrita autenticada. */
export interface SessaoDeTeste {
  usuarioId: string;
  email: string;
  cookie: string;
  csrfToken: string;
  cabecalhos: Record<string, string>;
}

export interface AppDeAcesso {
  app: FastifyInstance;
  banco: Banco;
  email: EmailDeMemoria;
  /** O relógio da API: o teste o move com `definir`. */
  relogio: { agora(): number; definir(instante: number): void };
  /** Tudo o que a API registrou no log (aplicação e segurança, no mesmo destino). */
  log(): string;
  /** Quantos hashes de senha passaram pela fila. */
  hashes(): number;
  /** Cada resposta que passou por `chamar`, com o que foi pedido. */
  respostas: { pedido: InjectOptions; resposta: LightMyRequestResponse }[];
  /** `app.inject`, guardando a resposta em `respostas`. */
  chamar(pedido: InjectOptions): Promise<LightMyRequestResponse>;
  /** Cria uma pessoa ativa com a SENHA e entra pelo login de verdade. */
  entrarComo(papel: "admin" | "editor"): Promise<SessaoDeTeste>;
  /** Entra pelo login de verdade com um e-mail e uma senha já existentes. */
  entrar(email: string, senha?: string): Promise<SessaoDeTeste>;
  hashDaSenha: string;
  /** Para o teste abrir a própria conexão (semear em massa, prender uma trava). */
  urlDoBanco: string;
  fechar(): Promise<void>;
}

export async function montarAppDeAcesso(
  ajustes: {
    acesso?: Partial<Configuracao["acesso"]>;
    email?: EmailSender;
    registrarConsultas?: boolean;
    concorrenciaDeHash?: number;
    hashesPorSegundo?: number;
    /** Hash contra o qual se confere quem não existe (padrão: um de verdade, caro). */
    hashFalso?: string;
  } = {},
): Promise<AppDeAcesso> {
  const doArquivo: BancoDoArquivo = await criarBancoDoArquivo();
  const banco = criarBanco({
    url: doArquivo.url,
    conexoes: { publico: 2, administracao: 5 },
    registrarConsultas: ajustes.registrarConsultas ?? false,
  });
  const hashDaSenha = await gerarHash(SENHA);
  const base = configuracaoDeTeste();
  const configuracao: Configuracao = {
    ...base,
    limiteGeralPorMinuto: 10_000,
    acesso: { ...base.acesso, origensDaAdmin: [ORIGEM], limiteAcessoPorIp: 1000, ...ajustes.acesso },
  };
  let agora = AGORA_DE_TESTE.getTime();
  const relogio = {
    agora: () => agora,
    definir: (instante: number) => {
      agora = instante;
    },
  };
  let hashes = 0;
  class FilaQueConta extends FilaDeHash {
    override executar<T>(tarefa: () => Promise<T>, bilhete?: () => void): Promise<T> {
      hashes += 1;
      return super.executar(tarefa, bilhete);
    }
  }
  const linhas: string[] = [];
  const destinoDoLog = new Writable({
    write(pedaco: Buffer, _codificacao, pronto) {
      linhas.push(pedaco.toString("utf8"));
      pronto();
    },
  });
  const email = new EmailDeMemoria();
  const app = await montarApp({
    configuracao,
    destinoDoLog,
    relogio,
    verificarBanco: () => Promise.resolve(),
    autenticar: criarAutenticacao({
      cliente: banco.administracao,
      configuracao: configuracao.acesso.sessao,
      relogio,
    }),
    acesso: {
      banco: banco.administracao,
      email: ajustes.email ?? email,
      filaDeHash: new FilaQueConta({
        concorrencia: ajustes.concorrenciaDeHash ?? 2,
        hashesPorSegundo: ajustes.hashesPorSegundo ?? 1000,
        relogio,
      }),
      hashFalso: ajustes.hashFalso ?? (await criarHashFalso()),
    },
  });
  await app.ready();

  const respostas: AppDeAcesso["respostas"] = [];
  const chamar = async (pedido: InjectOptions) => {
    const resposta = await app.inject(pedido);
    respostas.push({ pedido, resposta });
    return resposta;
  };

  let entradas = 0;
  async function entrar(enderecoDeEmail: string, senha = SENHA): Promise<SessaoDeTeste> {
    const resposta = await chamar({
      method: "POST",
      url: `${BASE}/login`,
      headers: { origin: ORIGEM },
      // Cada entrada de preparo vem de um IP próprio (198.51.100.0/24, de documentação): não gasta o limite por
      // IP de quem o teste observa, nem o das outras entradas.
      remoteAddress: `198.51.100.${String((entradas += 1) % 250)}`,
      payload: { email: enderecoDeEmail, senha },
    });
    if (resposta.statusCode !== 200) throw new Error(`login falhou com ${String(resposta.statusCode)}`);
    const cookie = /__Host-sessao=([^;]*)/.exec(String(resposta.headers["set-cookie"]))?.[1] ?? "";
    const { csrfToken, usuario } = resposta.json<{ csrfToken: string; usuario: { id: string } }>();
    return {
      usuarioId: usuario.id,
      email: enderecoDeEmail,
      cookie,
      csrfToken,
      cabecalhos: { cookie: `__Host-sessao=${cookie}`, origin: ORIGEM, "x-csrf-token": csrfToken },
    };
  }

  return {
    app,
    banco,
    email,
    relogio,
    log: () => linhas.join(""),
    hashes: () => hashes,
    respostas,
    chamar,
    hashDaSenha,
    urlDoBanco: doArquivo.url,
    entrar,
    async entrarComo(papel) {
      const pessoa = await criarUsuarioNoBanco(banco.administracao, { papel, senhaHash: hashDaSenha });
      return entrar(pessoa.email ?? "");
    },
    async fechar() {
      await app.close();
      await banco.fechar();
      await doArquivo.apagar();
    },
  };
}

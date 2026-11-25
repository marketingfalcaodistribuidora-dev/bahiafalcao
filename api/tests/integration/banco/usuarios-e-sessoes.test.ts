// Tabelas de acesso e usuários (spec 002, T002; plano §3; CA2.2, CA2.3, CA1.12, RN9, RN23):
// as restrições valem no próprio banco, não só no código. E-mail único e minúsculo, usuário
// excluído sem dado pessoal, só o hash dos tokens, tamanhos máximos e os índices combinados
// (nem um a mais, nem um a menos).
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { criarBancoDoArquivo, type BancoDoArquivo } from "../../apoio/banco.js";

let doArquivo: BancoDoArquivo;
let cliente: pg.Client;

beforeAll(async () => {
  doArquivo = await criarBancoDoArquivo();
  cliente = new pg.Client({ connectionString: doArquivo.url });
  await cliente.connect();
});

afterAll(async () => {
  await cliente.end();
  await doArquivo.apagar();
});

const AGORA = "2026-11-24T12:00:00Z";

/** O código do erro do PostgreSQL (e o nome da restrição) que a consulta provocou, ou null. */
async function falhaDe(sql: string, valores: unknown[] = []): Promise<{ codigo: string; restricao: string } | null> {
  try {
    await cliente.query(sql, valores);
    return null;
  } catch (erro) {
    const { code, constraint } = erro as { code: string; constraint?: string };
    return { codigo: code, restricao: constraint ?? "" };
  }
}

const UNICIDADE = "23505";
const CHECK = "23514";

/** Cria um usuário ativo e devolve o id. Cada teste usa e-mails diferentes. */
async function criarUsuario(email: string, extras: Record<string, unknown> = {}): Promise<string> {
  const campos = {
    nome: "Pessoa de Teste",
    email,
    senha_hash: "$argon2id$v=19$m=65536,t=3,p=1$c2Fs$aGFzaA",
    papel: "editor",
    situacao: "ativo",
    criado_em: AGORA,
    ...extras,
  };
  const colunas = Object.keys(campos);
  const marcadores = colunas.map((_, i) => `$${String(i + 1)}`).join(", ");
  const { rows } = await cliente.query<{ id: string }>(
    `INSERT INTO usuario (${colunas.join(", ")}) VALUES (${marcadores}) RETURNING id`,
    Object.values(campos),
  );
  return rows[0]?.id ?? "";
}

describe("usuario", () => {
  it("gera o id sozinho e começa sem erros de senha", async () => {
    const id = await criarUsuario("padroes@exemplo.com");

    const { rows } = await cliente.query<{ tentativas_falhas: number }>(
      "SELECT tentativas_falhas FROM usuario WHERE id = $1",
      [id],
    );
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(rows[0]?.tentativas_falhas).toBe(0);
  });

  it("recusa o mesmo e-mail duas vezes (único)", async () => {
    await criarUsuario("repetido@exemplo.com");

    const falha = await falhaDe(
      `INSERT INTO usuario (nome, email, senha_hash, papel, situacao, criado_em)
       VALUES ('Outra', 'repetido@exemplo.com', 'hash', 'editor', 'ativo', $1)`,
      [AGORA],
    );

    expect(falha).toEqual({ codigo: UNICIDADE, restricao: "usuario_email_key" });
  });

  it("recusa e-mail com maiúsculas (a aplicação normaliza para minúsculas)", async () => {
    const falha = await falhaDe(
      `INSERT INTO usuario (nome, email, senha_hash, papel, situacao, criado_em)
       VALUES ('Ana', 'Ana@Exemplo.com', 'hash', 'editor', 'ativo', $1)`,
      [AGORA],
    );

    expect(falha).toEqual({ codigo: CHECK, restricao: "usuario_email_minusculo" });
  });

  it("recusa papel e situação fora da lista", async () => {
    const papel = await falhaDe(
      `INSERT INTO usuario (nome, email, senha_hash, papel, situacao, criado_em)
       VALUES ('X', 'papel@exemplo.com', 'hash', 'dono', 'ativo', $1)`,
      [AGORA],
    );
    const situacao = await falhaDe(
      `INSERT INTO usuario (nome, email, senha_hash, papel, situacao, criado_em)
       VALUES ('X', 'situacao@exemplo.com', 'hash', 'editor', 'bloqueado', $1)`,
      [AGORA],
    );

    expect(papel?.codigo).toBe("22P02");
    expect(situacao?.codigo).toBe("22P02");
  });

  it("recusa nome acima de 120 caracteres e e-mail acima de 254", async () => {
    const nome = await falhaDe(
      `INSERT INTO usuario (nome, email, senha_hash, papel, situacao, criado_em)
       VALUES ($1, 'nome-longo@exemplo.com', 'hash', 'editor', 'ativo', $2)`,
      ["n".repeat(121), AGORA],
    );
    const email = await falhaDe(
      `INSERT INTO usuario (nome, email, senha_hash, papel, situacao, criado_em)
       VALUES ('X', $1, 'hash', 'editor', 'ativo', $2)`,
      [`${"a".repeat(250)}@x.com`, AGORA],
    );

    expect(nome).toEqual({ codigo: CHECK, restricao: "usuario_nome_tamanho" });
    expect(email).toEqual({ codigo: CHECK, restricao: "usuario_email_tamanho" });
  });

  it("convidado não tem senha; ativo e desativado têm", async () => {
    const convidadoComSenha = await falhaDe(
      `INSERT INTO usuario (nome, email, senha_hash, papel, situacao, criado_em)
       VALUES ('X', 'convidado-com-senha@exemplo.com', 'hash', 'editor', 'convidado', $1)`,
      [AGORA],
    );
    const ativoSemSenha = await falhaDe(
      `INSERT INTO usuario (nome, email, papel, situacao, criado_em)
       VALUES ('X', 'ativo-sem-senha@exemplo.com', 'editor', 'ativo', $1)`,
      [AGORA],
    );

    expect(convidadoComSenha).toEqual({ codigo: CHECK, restricao: "usuario_senha_conforme_situacao" });
    expect(ativoSemSenha).toEqual({ codigo: CHECK, restricao: "usuario_senha_conforme_situacao" });
  });

  it("quem não está excluído precisa de nome e e-mail", async () => {
    const semEmail = await falhaDe(
      `INSERT INTO usuario (nome, papel, situacao, criado_em) VALUES ('X', 'editor', 'convidado', $1)`,
      [AGORA],
    );

    expect(semEmail).toEqual({ codigo: CHECK, restricao: "usuario_dados_conforme_exclusao" });
  });

  it("excluído não guarda nome, e-mail nem senha, e vários excluídos convivem", async () => {
    const comDados = await falhaDe(
      `INSERT INTO usuario (nome, email, senha_hash, papel, situacao, criado_em, excluido_em)
       VALUES ('Ainda aqui', 'ainda@exemplo.com', 'hash', 'editor', 'excluido', $1, $1)`,
      [AGORA],
    );
    await cliente.query(
      `INSERT INTO usuario (papel, situacao, criado_em, excluido_em) VALUES ('editor', 'excluido', $1, $1)`,
      [AGORA],
    );
    const segundo = await falhaDe(
      `INSERT INTO usuario (papel, situacao, criado_em, excluido_em) VALUES ('editor', 'excluido', $1, $1)`,
      [AGORA],
    );

    expect(comDados).toEqual({ codigo: CHECK, restricao: "usuario_dados_conforme_exclusao" });
    expect(segundo).toBeNull();
  });

  it("o e-mail de quem foi excluído volta a poder ser usado", async () => {
    const id = await criarUsuario("reutilizavel@exemplo.com");
    await cliente.query(
      `UPDATE usuario SET nome = NULL, email = NULL, senha_hash = NULL, situacao = 'excluido', excluido_em = $2 WHERE id = $1`,
      [id, AGORA],
    );

    const falha = await falhaDe(
      `INSERT INTO usuario (nome, email, papel, situacao, criado_em)
       VALUES ('Nova pessoa', 'reutilizavel@exemplo.com', 'editor', 'convidado', $1)`,
      [AGORA],
    );

    expect(falha).toBeNull();
  });
});

describe("token", () => {
  it("recusa o mesmo hash duas vezes e tipo fora da lista", async () => {
    const usuario = await criarUsuario("token@exemplo.com");
    await cliente.query(
      `INSERT INTO token (usuario_id, tipo, hash, criado_em, expira_em) VALUES ($1, 'convite', 'hash-unico', $2, $2::timestamptz + interval '1 hour')`,
      [usuario, AGORA],
    );

    const repetido = await falhaDe(
      `INSERT INTO token (usuario_id, tipo, hash, criado_em, expira_em) VALUES ($1, 'redefinir_senha', 'hash-unico', $2, $2::timestamptz + interval '1 hour')`,
      [usuario, AGORA],
    );
    const tipo = await falhaDe(
      `INSERT INTO token (usuario_id, tipo, hash, criado_em, expira_em) VALUES ($1, 'outro', 'outro-hash', $2, $2::timestamptz + interval '1 hour')`,
      [usuario, AGORA],
    );

    expect(repetido).toEqual({ codigo: UNICIDADE, restricao: "token_hash_key" });
    expect(tipo?.codigo).toBe("22P02");
  });

  it("não aceita token de um usuário que não existe", async () => {
    const falha = await falhaDe(
      `INSERT INTO token (usuario_id, tipo, hash, criado_em, expira_em)
       VALUES (gen_random_uuid(), 'convite', 'sem-dono', $1, $1::timestamptz + interval '1 hour')`,
      [AGORA],
    );

    expect(falha?.codigo).toBe("23503");
  });

  it("guarda o e-mail novo só nos tokens de troca de e-mail", async () => {
    const usuario = await criarUsuario("troca@exemplo.com");

    const falha = await falhaDe(
      `INSERT INTO token (usuario_id, tipo, hash, criado_em, expira_em, email_novo)
       VALUES ($1, 'convite', 'convite-com-email', $2, $2::timestamptz + interval '1 hour', 'novo@exemplo.com')`,
      [usuario, AGORA],
    );
    const certo = await falhaDe(
      `INSERT INTO token (usuario_id, tipo, hash, criado_em, expira_em, email_novo)
       VALUES ($1, 'trocar_email', 'troca-com-email', $2, $2::timestamptz + interval '1 hour', 'novo@exemplo.com')`,
      [usuario, AGORA],
    );

    expect(falha).toEqual({ codigo: CHECK, restricao: "token_email_novo_so_na_troca" });
    expect(certo).toBeNull();
  });
});

describe("sessao", () => {
  it("recusa o mesmo hash de token e guarda só valores curtos de navegador, sistema e IP", async () => {
    const usuario = await criarUsuario("sessao@exemplo.com");
    const inserir = (hash: string, navegador: string, sistema: string, ip: string) =>
      falhaDe(
        `INSERT INTO sessao (usuario_id, token_hash, criada_em, ultimo_uso, expira_em, limite_em, navegador, sistema, ip)
         VALUES ($1, $2, $5, $5, $5, $5, $3, $4, $6)`,
        [usuario, hash, navegador, sistema, AGORA, ip],
      );

    expect(await inserir("hash-sessao", "Chrome", "Windows", "203.0.113.9")).toBeNull();
    expect(await inserir("hash-sessao", "Chrome", "Windows", "203.0.113.9")).toEqual({
      codigo: UNICIDADE,
      restricao: "sessao_token_hash_key",
    });
    expect((await inserir("outro-hash", "n".repeat(81), "Windows", "203.0.113.9"))?.restricao).toBe(
      "sessao_navegador_tamanho",
    );
    expect((await inserir("outro-hash-2", "Chrome", "s".repeat(81), "203.0.113.9"))?.restricao).toBe(
      "sessao_sistema_tamanho",
    );
    expect((await inserir("outro-hash-3", "Chrome", "Windows", "i".repeat(46)))?.restricao).toBe("sessao_ip_tamanho");
  });
});

describe("atividade", () => {
  it("guarda a ação sem dono (comandos de instalação) e limita o resumo", async () => {
    const semDono = await falhaDe(
      `INSERT INTO atividade (acao, resumo, ip, criado_em) VALUES ('criar_admin_cli', 'primeiro administrador', NULL, $1)`,
      [AGORA],
    );
    const longo = await falhaDe(`INSERT INTO atividade (acao, resumo, criado_em) VALUES ('login', $1, $2)`, [
      "r".repeat(201),
      AGORA,
    ]);

    expect(semDono).toBeNull();
    expect(longo).toEqual({ codigo: CHECK, restricao: "atividade_resumo_tamanho" });
  });

  it("mantém o histórico quando o usuário some do cadastro (não apaga em cascata)", async () => {
    const usuario = await criarUsuario("historico@exemplo.com");
    await cliente.query(`INSERT INTO atividade (usuario_id, acao, criado_em) VALUES ($1, 'login', $2)`, [
      usuario,
      AGORA,
    ]);

    const falha = await falhaDe("DELETE FROM usuario WHERE id = $1", [usuario]);

    expect(falha?.codigo).toBe("23503");
  });
});

describe("tentativa_desconhecida", () => {
  it("tem uma linha por chave e começa sem bloqueio", async () => {
    await cliente.query(
      `INSERT INTO tentativa_desconhecida (chave, falhas, primeira_falha_em) VALUES ('chave-1', 1, $1)`,
      [AGORA],
    );

    const repetida = await falhaDe(
      `INSERT INTO tentativa_desconhecida (chave, falhas, primeira_falha_em) VALUES ('chave-1', 1, $1)`,
      [AGORA],
    );
    const { rows } = await cliente.query<{ bloqueado_ate: Date | null }>(
      "SELECT bloqueado_ate FROM tentativa_desconhecida WHERE chave = 'chave-1'",
    );

    expect(repetida?.codigo).toBe(UNICIDADE);
    expect(rows[0]?.bloqueado_ate).toBeNull();
  });
});

describe("índices (plano §3: cada um com a consulta que o usa, e nenhum a mais)", () => {
  it("existem só os combinados, além das chaves primárias", async () => {
    const { rows } = await cliente.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
       WHERE schemaname = 'public'
         AND tablename IN ('usuario', 'token', 'sessao', 'atividade', 'tentativa_desconhecida')
         AND indexname NOT LIKE '%_pkey'
       ORDER BY indexname`,
    );

    expect(rows.map((linha) => linha.indexname)).toEqual([
      "atividade_criado_em_idx",
      "sessao_token_hash_key",
      "sessao_usuario_id_idx",
      "tentativa_desconhecida_primeira_falha_em_idx",
      "token_hash_key",
      "token_um_trocar_email_pendente",
      "token_usuario_id_tipo_criado_em_idx",
      "usuario_email_key",
    ]);
  });
});

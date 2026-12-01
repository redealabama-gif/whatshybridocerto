/**
 * Semente genérica para testes de isolamento e de exclusão (E2-1, E3-1).
 *
 * Dá a uma conta uma linha em CADA tabela com workspace_id, com um marcador em
 * toda coluna de texto — e JSON válido onde o código faz JSON.parse da coluna
 * (lido do próprio src/), senão a rota quebraria para a própria conta e o
 * teste não provaria nada. Também tira "fotos" de todas as linhas da conta.
 *
 * Requer o banco do helper ./app (ensureDb() já chamado).
 */
const fs = require('fs');
const path = require('path');
const { database } = require('./app');

const SRC = path.resolve(__dirname, '../../../src');

const PARECE_JSON =
  /json|meta|settings|config|payload|context|tags|attributes|history|variables|options|features|rules|steps|nodes|edges|filters|params|extra|labels|stats|scores|keywords|entities|slots|buttons|attachments|headers|data$/i;
const PARECE_ENUM =
  /status|type|role|stage|priority|direction|channel|source|kind|category|level|provider|plan|state|mode|visibility|sentiment|intent|outcome|result|action|event|format|language|locale|currency|interval|frequency|cycle|tier|method|scope|origin/i;

const tabelas = () =>
  database
    .all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .map((r) => r.name);
const colunas = (t) => database.all(`PRAGMA table_info("${t}")`);
const fksDe = (t) => database.all(`PRAGMA foreign_key_list("${t}")`);

// Colunas que o código lê como JSON (JSON.parse(linha.coluna) e afins em src/):
// recebem JSON válido — lista se o nome é de lista, objeto se não —, senão a
// própria conta A tomaria 500 e a rota deixaria de provar alguma coisa.
const COLUNAS_JSON = (() => {
  const achadas = new Set();
  const re =
    /(?:JSON\.parse|safeJsonParse|safeParse|parseJson|parseJSON|tryParse|jsonParse|parseMaybeJson)\(\s*[A-Za-z_$][\w$]*\??\.([a-z_]+)/g;
  const andar = (dir) => {
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, f.name);
      if (f.isDirectory()) andar(p);
      else if (f.name.endsWith('.js'))
        for (const m of fs.readFileSync(p, 'utf8').matchAll(re)) achadas.add(m[1]);
    }
  };
  andar(SRC);
  return achadas;
})();
const PARECE_LISTA =
  /(tags|labels|keywords|interactions|messages|events|facts|variants|fields|variables|contacts|list|whitelist|blacklist|items|ids|^to)$/;

// a linha tem de nascer "viva": nada de apagada, arquivada, revogada ou vencida
const MARCA_DE_FIM =
  /deleted|archived|revoked|removed|disabled|blocked|banned|expired|suspended|purged|cancel/i;
const VALIDADE = /expires|valid_until|until$|deadline|ends_at|end_at/i;

function valorPara(c, tabela, marca, conta, idDe) {
  const tipo = String(c.type || '').toUpperCase();
  if (c.name === 'workspace_id') return conta.ws;
  if (c.name === 'user_id' || c.name === 'owner_id' || c.name === 'created_by') return conta.user;
  if (MARCA_DE_FIM.test(c.name)) return /INT|BOOL/.test(tipo) ? 0 : null;
  if (VALIDADE.test(c.name)) return new Date(Date.now() + 365 * 86400000).toISOString();
  if (/INT|BOOL/.test(tipo)) return 1;
  if (/REAL|FLOA|DOUB|NUM|DEC/.test(tipo)) return 1;
  if (/DATE|TIME/.test(tipo)) return new Date().toISOString();
  if (/BLOB/.test(tipo)) return null;
  if (COLUNAS_JSON.has(c.name) || PARECE_JSON.test(c.name)) {
    const texto = `${marca} ${tabela}.${c.name}`;
    return JSON.stringify(PARECE_LISTA.test(c.name) ? [texto] : { canario: texto });
  }
  return `${marca} ${tabela}.${c.name} ${idDe}`;
}

function semearConta(conta, marca) {
  const ids = { users: conta.user, workspaces: conta.ws };
  const semeadas = [];
  const falhas = {};
  const alvo = tabelas().filter(
    (t) => colunas(t).some((c) => c.name === 'workspace_id') && !['users', 'workspaces'].includes(t)
  );
  // pais antes dos filhos: até 6 passadas resolvendo as FKs
  let pendentes = alvo.slice();
  for (let passada = 0; passada < 6 && pendentes.length; passada++) {
    const ainda = [];
    for (const t of pendentes) {
      const cols = colunas(t);
      const fks = fksDe(t);
      const idDe = `${conta.ws}-${t}`;
      const tentativas = [
        (c) => true, // tudo preenchido
        (c) => !PARECE_ENUM.test(c.name) || (c.notnull && c.dflt_value == null), // sem colunas "enum"
        (c) => c.notnull && c.dflt_value == null, // só o obrigatório
      ];
      let ok = false;
      let erro;
      for (const usar of tentativas) {
        const linha = {};
        for (const c of cols) {
          const fk = fks.find((f) => f.from === c.name);
          if (c.name === 'workspace_id') {
            linha[c.name] = conta.ws;
            continue;
          }
          if (c.pk && /INT/i.test(c.type || '')) continue;
          if (c.pk) {
            linha[c.name] = idDe;
            continue;
          }
          if (fk) {
            const pai = ids[fk.table];
            if (pai) linha[c.name] = pai;
            else if (c.notnull && c.dflt_value == null) linha[c.name] = `${idDe}-${c.name}`;
            continue;
          }
          if (c.name === 'workspace_id' || usar(c))
            linha[c.name] = valorPara(c, t, marca, conta, idDe);
        }
        const nomes = Object.keys(linha);
        try {
          const r = database.run(
            `INSERT INTO "${t}" (${nomes.map((n) => `"${n}"`).join(', ')}) VALUES (${nomes.map(() => '?').join(', ')})`,
            nomes.map((n) => linha[n])
          );
          const pk = cols.find((c) => c.pk);
          ids[t] =
            pk && /INT/i.test(pk.type || '')
              ? r.lastInsertRowid || r.lastID
              : linha[pk ? pk.name : 'id'];
          ok = true;
          break;
        } catch (e) {
          erro = e.message;
        }
      }
      if (ok) semeadas.push(t);
      else {
        falhas[t] = erro;
        ainda.push(t);
      }
    }
    pendentes = ainda;
  }
  for (const t of semeadas) delete falhas[t];
  return { ids, semeadas, falhas };
}

/** Todas as linhas de uma conta, em todas as tabelas com workspace_id (para comparar antes × depois). */
function fotoDaConta(ws) {
  const foto = {};
  for (const t of tabelas()) {
    if (!colunas(t).some((c) => c.name === 'workspace_id')) continue;
    foto[t] = JSON.stringify(
      database.all(`SELECT * FROM "${t}" WHERE workspace_id = ? ORDER BY rowid`, [ws])
    );
  }
  return foto;
}

module.exports = { semearConta, fotoDaConta, tabelas, colunas, fksDe };

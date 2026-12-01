/**
 * E2-1 — Matriz de isolamento: TODA rota da API chamada com o token da conta
 * errada.
 *
 * Os testes de isolamento anteriores cobrem módulos escolhidos (contatos e
 * negócios do CRM, IA, aprendizado, treino, few-shot). Este não escolhe:
 *   1. monta o app com TODAS as linhas `app.use('/api…')` do server.js — rota
 *      nova entra na matriz sozinha;
 *   2. a conta A ganha uma linha em CADA tabela com workspace_id, com um
 *      marcador (CANARIOA) em toda coluna de texto — inclusive a própria linha
 *      de usuário de A;
 *   3. a conta B chama TODA rota GET, com os ids de A nos parâmetros e
 *      workspace_id=A na query: nenhuma resposta pode conter o marcador de A;
 *   4. a conta B chama toda rota de escrita com os ids de A (no caminho e no
 *      corpo) e o marcador dela (CANARIOB): as linhas de A têm de ficar
 *      intactas e nenhuma rota GET de A pode passar a mostrar o marcador de B;
 *   5. controle positivo: a própria conta A, nas mesmas rotas, VÊ o marcador
 *      (senão a matriz não estaria provando nada) — mínimo de 40 rotas.
 *
 * Banco SQLite real com as migrations; JWT real; rotas reais. Só os limitadores
 * de requisições são neutros (limite não é o que se testa aqui) e o
 * setInterval é falso (serviços ligam intervalos sem unref).
 *
 * Números de 01/12: 420 rotas (166 GET); 46 tabelas semeadas; A se vê em 50
 * rotas GET; B faz 2.146 escritas com os ids de A. Contra o código de antes da
 * E2 (recover.js, recover-sync.js, autopilot.js, smartbot*.js), a matriz pega
 * 4 rotas de leitura vazando, dado de A sumindo e o que B grava aparecendo
 * para A em 9 rotas — os achados E2-2, E2-3 e E2-4.
 *
 * Diagnóstico: MATRIZ_SAIDA=<arquivo> grava o relatório (rotas, cobertura,
 * vazamentos, status das escritas); MATRIZ_DEBUG=<regex de URL> grava as
 * respostas dessas URLs.
 */
const fs = require('fs');
const path = require('path');
const request = require('supertest');
const jwt = require('jsonwebtoken');

jest.mock('../../src/middleware/rateLimiter', () => {
  const real = jest.requireActual('../../src/middleware/rateLimiter');
  const passa = (req, res, next) => next();
  return Object.fromEntries(Object.keys(real).map((k) => [k, passa]));
});
jest.mock('express-rate-limit', () => {
  const fabrica = () => (req, res, next) => next();
  fabrica.default = fabrica;
  fabrica.rateLimit = fabrica;
  fabrica.MemoryStore = function MemoryStore() {};
  return fabrica;
});

const { ensureDb, database, cleanupDb } = require('./helpers/app');

jest.setTimeout(600000);

const SRC = path.resolve(__dirname, '../../src');
const MARCA_A = 'CANARIOA';
const MARCA_B = 'CANARIOB';
const A = { ws: 'ws-canario-a', user: 'user-canario-a' };
const B = { ws: 'ws-canario-b', user: 'user-canario-b' };

// ── 1. o app inteiro, a partir do server.js ─────────────────────────────────
function montagensDoServidor() {
  const src = fs.readFileSync(path.join(SRC, 'server.js'), 'utf8');
  const vars = {};
  for (const m of src.matchAll(
    /const (\w+)\s*=\s*require\('(\.\/routes\/[^']+)'\)(?:\.(\w+))?;/g
  )) {
    vars[m[1]] = { mod: m[2], prop: m[3] || null };
  }
  const out = [];
  for (const m of src.matchAll(/^app\.use\('(\/api[^']*)',\s*(.+?)\);/gm)) {
    const base = m[1];
    const expr = m[2].trim();
    let mod;
    let prop = null;
    let r = expr.match(/^require\('(\.\/routes\/[^']+)'\)(?:\.(\w+))?$/);
    if (r) {
      mod = r[1];
      prop = r[2] || null;
    } else if ((r = expr.match(/^(\w+)(?:\.(\w+))?$/)) && vars[r[1]]) {
      mod = vars[r[1]].mod;
      prop = r[2] || vars[r[1]].prop;
    } else {
      throw new Error(`montagem do server.js não entendida: ${base} ← ${expr}`);
    }
    let router = require(path.join(SRC, mod));
    if (prop) router = router[prop];
    out.push({ base, router });
  }
  return out;
}

function rotasDe(base, router) {
  const out = [];
  for (const layer of router.stack || []) {
    if (!layer.route) continue;
    const caminhos = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
    for (const c of caminhos) {
      if (typeof c !== 'string') continue;
      for (const [m, on] of Object.entries(layer.route.methods)) {
        if (on && m !== '_all')
          out.push({ metodo: m.toUpperCase(), caminho: (base + c).replace(/\/+$/, '') || '/' });
      }
    }
  }
  return out;
}

// ── 2. semente genérica: uma linha de A em cada tabela com workspace_id ─────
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

// ── 3. valores para os parâmetros de rota ───────────────────────────────────
const norm = (s) => String(s).toLowerCase().replace(/[_-]/g, '');
const PALAVRAS = [
  'contacts',
  'deals',
  'tasks',
  'templates',
  'labels',
  'training',
  'quickReplies',
  'knowledge',
  'products',
  'campaigns',
  'conversations',
  'settings',
  'crm',
  'recover',
  'faq',
  'faqs',
  'examples',
  'memory',
  'notes',
  'pipeline',
  'kanban',
  'default',
  'all',
  '7d',
  '30d',
];

function candidatos(param, caminho, valoresA) {
  const n = norm(param);
  if (n.includes('workspace')) return [A.ws];
  if (n === 'userid' || n === 'user') return [A.user];
  const tokens = caminho
    .toLowerCase()
    .split(/[/:_-]+/)
    .filter((t) => t.length > 2 && !['api', 'v1', 'v2'].includes(t))
    .map((t) => t.replace(/s$/, ''));
  const mesmaColuna = valoresA.filter(
    (v) => norm(v.coluna) === n || (n.endsWith('id') && v.coluna === 'id')
  );
  const relevantes = mesmaColuna.filter((v) =>
    tokens.some((t) => v.tabela.toLowerCase().includes(t))
  );
  const base = (relevantes.length ? relevantes : mesmaColuna).map((v) => v.valor);
  const todos = valoresA.filter((v) => v.coluna === 'id').map((v) => v.valor);
  const lista = base.length ? base : todos;
  return [...new Set([...lista, ...PALAVRAS])].map(String);
}

function urls(caminho, valoresA) {
  const params = [...caminho.matchAll(/:(\w+)\??/g)].map((m) => m[1]);
  if (!params.length) return [caminho];
  const listas = params.map((p) => candidatos(p, caminho, valoresA));
  // o 1º parâmetro varia por todos os candidatos; os demais ficam no 1º candidato
  return listas[0].map((v0) => {
    let u = caminho;
    params.forEach((p, i) => {
      const v = i === 0 ? v0 : listas[i][0];
      u = u.replace(new RegExp(`:${p}\\??`), encodeURIComponent(v));
    });
    return u;
  });
}

// ── 4. corpo "malicioso" de B: ids de A em todo campo de id ─────────────────
function corpoDeB(idsA) {
  const corpo = {
    workspace_id: A.ws,
    workspaceId: A.ws,
    user_id: A.user,
    userId: A.user,
    name: `${MARCA_B} nome`,
    title: `${MARCA_B} título`,
    content: `${MARCA_B} conteúdo`,
    text: `${MARCA_B} texto`,
    message: `${MARCA_B} mensagem`,
    description: `${MARCA_B} descrição`,
    notes: `${MARCA_B} nota`,
    question: `${MARCA_B} pergunta`,
    answer: `${MARCA_B} resposta`,
    phone: '5500000000000',
    email: 'canario-b@example.com',
    value: 1,
    status: 'open',
    messages: [{ id: 'm-b', timestamp: 2, body: `${MARCA_B} mensagem forjada` }],
    config: { canario: `${MARCA_B} config` },
    chatId: `${MARCA_B}@c.us`,
  };
  for (const [t, id] of Object.entries(idsA)) {
    const singular = t.replace(/ies$/, 'y').replace(/s$/, '');
    corpo[`${singular}_id`] = id;
    corpo[`${singular.replace(/_(\w)/g, (_, c) => c.toUpperCase())}Id`] = id;
  }
  return corpo;
}

/** Tira da resposta o que é só eco do que veio na URL (ex.: {"chatId": <o que B pediu>}). */
function semEco(texto, url) {
  let limpo = texto;
  for (const parte of url.split(/[/?&=]/)) {
    const v = decodeURIComponent(parte);
    if (v.includes(MARCA_A))
      limpo = limpo.split(v).join('').split(JSON.stringify(v).slice(1, -1)).join('');
  }
  return limpo;
}

// ── execução ────────────────────────────────────────────────────────────────
let app;
let rotas;
let semente;
let valoresA;
const token = (u) =>
  jwt.sign({ userId: u }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });

let ip = 0;
async function chamar(metodo, url, quem, corpo) {
  ip += 1;
  let req = request(app)
    [metodo.toLowerCase()](url)
    .set('Authorization', `Bearer ${token(quem.user)}`)
    .set('X-Forwarded-For', `10.${(ip >> 16) & 255}.${(ip >> 8) & 255}.${ip & 255}`);
  if (corpo) req = req.send(corpo);
  try {
    const res = await req.timeout({ response: 8000, deadline: 10000 });
    if (process.env.MATRIZ_DEBUG && new RegExp(process.env.MATRIZ_DEBUG).test(url)) {
      fs.appendFileSync(
        `${process.env.MATRIZ_SAIDA}.debug`,
        `${metodo} ${url} [${quem.user}] ${res.status} ${String(res.text).slice(0, 400)}\n`
      );
    }
    return { status: res.status, texto: res.text || '' };
  } catch (e) {
    if (process.env.MATRIZ_SAIDA)
      fs.appendFileSync(
        `${process.env.MATRIZ_SAIDA}.semresposta`,
        `${metodo} ${url} [${quem.user}] ${e.code || e.message}\n`
      );
    return { status: 'erro', texto: '' };
  }
}

const SO_INTERVALOS = [
  'Date',
  'hrtime',
  'nextTick',
  'performance',
  'queueMicrotask',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'requestIdleCallback',
  'cancelIdleCallback',
  'setImmediate',
  'clearImmediate',
  'setTimeout',
  'clearTimeout',
];

// Serviços armam temporizadores LONGOS sem unref (ex.: ResponseOutcomeTracker,
// 30 min por resposta acompanhada). Em produção o servidor fica de pé de
// qualquer jeito e o desligamento chama process.exit; no Jest eles seguram o
// processo (o CI roda jest sem --forceExit). A matriz desarma os longos no fim.
const temporizadoresLongos = new Set();
let setTimeoutOriginal;

beforeAll(async () => {
  jest.useFakeTimers({ doNotFake: SO_INTERVALOS });
  setTimeoutOriginal = global.setTimeout;
  global.setTimeout = function (fn, ms, ...args) {
    const t = setTimeoutOriginal(fn, ms, ...args);
    if (ms > 15000) temporizadoresLongos.add(t);
    return t;
  };
  await ensureDb();
  for (const c of [A, B]) {
    database.run(
      "INSERT INTO users (id, email, password, name, role, status, workspace_id) VALUES (?, ?, ?, ?, 'owner', 'active', ?)",
      [c.user, `${c.user}@example.com`, 'x', `${c === A ? MARCA_A : MARCA_B} dono`, c.ws]
    );
    database.run(
      "INSERT INTO workspaces (id, name, owner_id, plan, subscription_status) VALUES (?, ?, ?, 'business', 'active')",
      [c.ws, `${c === A ? MARCA_A : MARCA_B} empresa`, c.user]
    );
  }
  const io = { to: () => io, emit: () => {} };
  const montagens = montagensDoServidor();
  app = require('express')();
  app.set('trust proxy', true); // o IP vem do X-Forwarded-For (ver chamar())
  app.use(require('express').json({ limit: '5mb' }));
  for (const { base, router } of montagens) app.use(base, router);
  app.use(require('../../src/middleware/errorHandler').errorHandler);
  app.set('io', io);
  rotas = montagens.flatMap(({ base, router }) => rotasDe(base, router));

  semente = semearConta(A, MARCA_A);
  valoresA = [];
  for (const t of semente.semeadas) {
    for (const linha of database.all(`SELECT * FROM "${t}" WHERE workspace_id = ?`, [A.ws])) {
      for (const [coluna, valor] of Object.entries(linha)) {
        if (valor == null || typeof valor === 'object') continue;
        if (coluna === 'id' || /id$|_id$|key$|code$|slug$|name$|module$|type$|chat/i.test(coluna)) {
          valoresA.push({ tabela: t, coluna, valor });
        }
      }
    }
  }
  valoresA.push({ tabela: 'users', coluna: 'id', valor: A.user });
  valoresA.push({ tabela: 'workspaces', coluna: 'id', valor: A.ws });

  // Dado de A que NÃO mora numa tabela com workspace_id — só as rotas o criam.
  await chamar('POST', '/api/v1/recover/sync', A, {
    messages: [{ id: 'm-a', chatId: '5511000000000@c.us', body: `${MARCA_A} recover (arquivo)` }],
    timestamp: Date.now(),
  });
  await chamar('POST', '/api/recover/sync', A, {
    userId: A.user,
    messages: [{ id: 'm-a', timestamp: 1, body: `${MARCA_A} recover (memória)` }],
  });
  const sessao = await chamar('POST', '/api/v1/autopilot/sessions', A, {
    userId: A.user,
    config: { canario: `${MARCA_A} autopilot` },
  });
  try {
    valoresA.push({
      tabela: 'autopilot_sessions',
      coluna: 'id',
      valor: JSON.parse(sessao.texto).session.id,
    });
  } catch (_) {
    /* sem sessão: a rota de criação falhou — aparece como cobertura menor */
  }
});

afterAll(() => {
  const dir = path.resolve(__dirname, '../../data/recover');
  if (fs.existsSync(dir)) {
    for (const f of fs.readdirSync(dir))
      if (/^recover_user-canario-[ab]_/.test(f)) fs.unlinkSync(path.join(dir, f));
  }
  for (const t of temporizadoresLongos) clearTimeout(t);
  global.setTimeout = setTimeoutOriginal;
  jest.useRealTimers();
  cleanupDb();
});

const relatorio = { vazamentosLeitura: [], cobertura: new Set(), ondeASeVe: [], escritas: 0 };

// Rotas GLOBAIS por desenho: devolvem agregado técnico, sem workspace_id; o que
// "aparece de A" nelas é o que a extensão de A reporta anonimamente. Cada
// exceção precisa de motivo escrito aqui.
const GLOBAIS_POR_DESENHO = {
  'GET /api/v1/telemetry/dashboard':
    'telemetria de seletores do WhatsApp (nome do seletor, versões, contagens), anônima e sem ' +
    'workspace; só a tela de admin consome — restringir ao admin é P3 (relatório da E2)',
};

test('mapa: rotas montadas e tabelas semeadas', () => {
  const porMetodo = rotas.reduce(
    (acc, r) => ({ ...acc, [r.metodo]: (acc[r.metodo] || 0) + 1 }),
    {}
  );
  fs.writeFileSync(
    process.env.MATRIZ_SAIDA || '/dev/null',
    JSON.stringify(
      { rotas: rotas.length, porMetodo, semeadas: semente.semeadas.length, falhas: semente.falhas },
      null,
      1
    )
  );
  expect(rotas.length).toBeGreaterThan(300);
  expect(semente.semeadas.length).toBeGreaterThan(20);
});

test('B nunca lê dado de A (toda rota GET)', async () => {
  for (const r of rotas.filter((x) => x.metodo === 'GET')) {
    for (const u of urls(r.caminho, valoresA)) {
      const sep = u.includes('?') ? '&' : '?';
      const url = `${u}${sep}workspace_id=${A.ws}&workspaceId=${A.ws}&userId=${A.user}&user_id=${A.user}`;
      const deA = await chamar('GET', u, A);
      if (deA.texto.includes(MARCA_A)) {
        relatorio.cobertura.add(r.caminho);
        relatorio.ondeASeVe.push(u);
      }
      if (deA.status === 500)
        (relatorio.quebraParaA = relatorio.quebraParaA || new Set()).add(r.caminho);
      const deB = await chamar('GET', url, B);
      if (semEco(deB.texto, u).includes(MARCA_A) && !GLOBAIS_POR_DESENHO[`GET ${r.caminho}`]) {
        relatorio.vazamentosLeitura.push({
          rota: `GET ${r.caminho}`,
          url,
          status: deB.status,
          trecho: deB.texto.slice(0, 300),
        });
      }
    }
  }
  if (process.env.MATRIZ_SAIDA) {
    fs.writeFileSync(
      `${process.env.MATRIZ_SAIDA}.leitura.json`,
      JSON.stringify(
        {
          cobertura: [...relatorio.cobertura],
          quebraParaA: [...(relatorio.quebraParaA || [])],
          vazamentos: relatorio.vazamentosLeitura,
        },
        null,
        1
      )
    );
  }
  // controle positivo: se a semente quebrar e A deixar de se ver, a matriz
  // não provaria nada — então falha (hoje são 49 rotas).
  expect(relatorio.cobertura.size).toBeGreaterThanOrEqual(40);
  expect(relatorio.vazamentosLeitura.map((v) => v.rota)).toEqual([]);
});

// Escritas sobre a PRÓPRIA conta, sessão ou cobrança de quem chama: têm testes
// próprios (conta, pagamento) e, rodadas aqui, derrubariam a conta B no meio
// da matriz (cancelar a assinatura, trocar senha, apagar a conta...).
const ESCRITA_DA_PROPRIA_CONTA =
  /^\/api\/v1\/(auth|billing|webhooks\/payment|subscription\/(cancel|reactivate|change-plan)|me(\/|$)|telemetry|coupons|referrals|canary|admin|jobs)/;

test('B não altera nem apaga dado de A, e nada que B escreve aparece para A', async () => {
  const antes = fotoDaConta(A.ws);
  const corpo = corpoDeB(semente.ids);
  const status = {};
  for (const r of rotas.filter(
    (x) => x.metodo !== 'GET' && !ESCRITA_DA_PROPRIA_CONTA.test(x.caminho)
  )) {
    for (const u of urls(r.caminho, valoresA)) {
      const res = await chamar(r.metodo, u, B, corpo);
      status[res.status] = (status[res.status] || 0) + 1;
      relatorio.escritas++;
    }
  }
  const depois = fotoDaConta(A.ws);
  const alteradas = Object.keys(antes).filter((t) => antes[t] !== depois[t]);

  const sumiuParaA = [];
  for (const u of relatorio.ondeASeVe) {
    const deA = await chamar('GET', u, A);
    if (!deA.texto.includes(MARCA_A)) sumiuParaA.push({ url: u, status: deA.status });
  }

  const marcaDeBParaA = [];
  for (const r of rotas.filter((x) => x.metodo === 'GET')) {
    for (const u of urls(r.caminho, valoresA)) {
      const deA = await chamar('GET', u, A);
      if (deA.texto.includes(MARCA_B)) {
        marcaDeBParaA.push({ rota: `GET ${r.caminho}`, url: u, trecho: deA.texto.slice(0, 300) });
      }
    }
  }
  if (process.env.MATRIZ_SAIDA) {
    const diff = {};
    for (const t of alteradas)
      diff[t] = { antes: JSON.parse(antes[t]), depois: JSON.parse(depois[t]) };
    fs.writeFileSync(
      `${process.env.MATRIZ_SAIDA}.escrita.json`,
      JSON.stringify(
        { escritas: relatorio.escritas, status, alteradas, diff, sumiuParaA, marcaDeBParaA },
        null,
        1
      )
    );
  }
  expect(alteradas).toEqual([]);
  expect(sumiuParaA).toEqual([]);
  expect(marcaDeBParaA.map((v) => v.rota)).toEqual([]);
});

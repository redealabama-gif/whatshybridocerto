/**
 * E3-6 — o módulo de CRM do painel (whatshybrid-extension/modules/crm.js) tem
 * a PRÓPRIA sincronização com o servidor (POST /api/v1/crm/sync), além do
 * DataSyncManager. Este teste roda o crm.js REAL num contexto isolado, contra
 * as rotas reais, com o chrome.storage persistindo entre "aberturas" do
 * painel (cada abertura é um contexto novo que chama CRMModule.init()).
 *
 * O que não pode acontecer:
 *   1. abrir o painel apagar o que o usuário escreveu no contato (observações,
 *      empresa) e o histórico de atividades;
 *   2. contato criado sem internet sumir quando o painel é aberto de novo;
 *   3. contato apagado voltar na sincronização seguinte.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const { ensureDb, buildApp, database, cleanupDb } = require('./helpers/app');

const SRC_CRM = fs.readFileSync(
  path.resolve(__dirname, '../../../whatshybrid-extension/modules/crm.js'),
  'utf8'
);
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const nada = () => {};
const silencioso = { log: nada, info: nada, warn: nada, error: nada, debug: nada };
const SERVIDOR = 'http://servidor.teste';

let app;
let n = 0;

function contaNova() {
  n += 1;
  const user = `user-crm-${n}`;
  const ws = `ws-crm-${n}`;
  database.run(
    "INSERT INTO users (id, email, password, name, role, status, workspace_id) VALUES (?, ?, 'x', 'x', 'owner', 'active', ?)",
    [user, `${user}@example.com`, ws]
  );
  database.run(
    "INSERT INTO workspaces (id, name, owner_id, plan, subscription_status) VALUES (?, 'x', ?, 'pro', 'active')",
    [ws, user]
  );
  return jwt.sign({ userId: user }, process.env.JWT_SECRET, {
    algorithm: 'HS256',
    expiresIn: '1h',
  });
}

/** chrome.storage.local com as duas formas de chamada que o crm.js usa. */
function armazenamento(dados) {
  const responder = (valor, cb) => {
    if (typeof cb === 'function') {
      cb(valor);
      return undefined;
    }
    return Promise.resolve(valor);
  };
  return {
    local: {
      get: (k, cb) => {
        const chaves = Array.isArray(k) ? k : typeof k === 'string' ? [k] : Object.keys(k || dados);
        const out = {};
        for (const c of chaves) if (c in dados) out[c] = clone(dados[c]);
        return responder(out, cb);
      },
      set: (obj, cb) => {
        for (const [c, v] of Object.entries(obj)) dados[c] = clone(v);
        return responder(undefined, cb);
      },
      remove: (k, cb) => {
        for (const c of [].concat(k)) delete dados[c];
        return responder(undefined, cb);
      },
    },
    onChanged: { addListener: nada },
  };
}

/** fetch do navegador → app Express real. */
async function fetchDoServidor(url, opts = {}) {
  const u = new URL(url);
  let r = request(app)[(opts.method || 'GET').toLowerCase()](u.pathname + u.search);
  for (const [k, v] of Object.entries(opts.headers || {})) r = r.set(k, v);
  if (opts.body) r = r.send(JSON.parse(opts.body));
  const res = await r;
  return {
    ok: res.status >= 200 && res.status < 300,
    status: res.status,
    json: async () => res.body,
  };
}

/** Abre o painel: crm.js real num contexto novo, sobre o MESMO storage. */
async function abrirCRM(dados) {
  const window = { addEventListener: nada, EventBus: { on: nada, emit: nada } };
  const contexto = {
    window,
    chrome: { storage: armazenamento(dados), runtime: { sendMessage: async () => ({}) } },
    document: { addEventListener: nada, readyState: 'complete' },
    console: silencioso,
    fetch: fetchDoServidor,
    setInterval: () => 0,
    clearInterval: nada,
    setTimeout: (fn) => {
      fn();
      return 0;
    },
    clearTimeout: nada,
  };
  vm.runInNewContext(SRC_CRM, contexto, { filename: 'crm.js' });
  await window.CRMModule.init();
  return window.CRMModule;
}

function navegadorLogado(token, crm) {
  return {
    whl_backend_url: SERVIDOR,
    whl_backend_config: { url: SERVIDOR, token },
    whl_crm_v2: crm,
  };
}

const contato = (id, extra = {}) => ({
  id,
  phone: `55119${String(n).padStart(4, '0')}${id.length}000`,
  name: `Cliente ${id}`,
  email: '',
  company: '',
  notes: '',
  tags: [],
  labels: [],
  stage: 'new',
  source: 'manual',
  createdAt: '2026-11-01T10:00:00.000Z',
  updatedAt: '2026-11-01T10:00:00.000Z',
  ...extra,
});

beforeAll(async () => {
  await ensureDb();
  app = buildApp({
    '/api/v1/crm': require('../../src/routes/crm'),
    '/api/v1/contacts': require('../../src/routes/contacts'),
  });
  // como no server.js (app.set('io', io)): as rotas de contato avisam o painel
  app.set('io', { to: () => ({ emit: () => {} }) });
});
afterAll(() => cleanupDb());

// o id do contato é chave única na tabela do servidor: um por conta
const ids = () => ({ c1: `c1_${n}`, c2: `c2_${n}`, off: `c_offline_${n}` });

test('1. abrir o painel não apaga observações, empresa e atividades', async () => {
  const token = contaNova();
  const { c1: id1 } = ids();
  const dados = navegadorLogado(token, {
    contacts: [contato(id1, { notes: 'Prefere PIX; ligar à tarde', company: 'Loja Azul' })],
    deals: [],
    activities: [
      {
        id: 'a1',
        contactId: id1,
        type: 'note',
        content: 'Pediu orçamento',
        createdAt: '2026-11-02T09:00:00.000Z',
      },
    ],
    pipeline: null,
    lastSync: '2026-11-02T09:00:00.000Z',
  });
  await abrirCRM(dados); // 1ª abertura: sobe para o servidor
  await abrirCRM(dados); // 2ª abertura
  const c1 = dados.whl_crm_v2.contacts.find((c) => c.id === id1);
  expect(c1).toBeDefined();
  expect(c1.notes).toBe('Prefere PIX; ligar à tarde');
  expect(c1.company).toBe('Loja Azul');
  expect(dados.whl_crm_v2.activities.map((a) => a.id)).toEqual(['a1']);
});

test('2. contato criado sem internet não some ao abrir o painel de novo', async () => {
  const token = contaNova();
  const { c1, off } = ids();
  const dados = navegadorLogado(token, {
    contacts: [contato(c1)],
    deals: [],
    activities: [],
    pipeline: null,
    lastSync: '2026-11-02T09:00:00.000Z',
  });
  await abrirCRM(dados); // c1 sobe
  // sem internet: o contato novo fica só no navegador
  dados.whl_crm_v2.contacts.push(contato(off, { name: 'Criado sem internet' }));
  await abrirCRM(dados);
  expect(dados.whl_crm_v2.contacts.map((c) => c.id)).toEqual(expect.arrayContaining([c1, off]));
});

test('3. contato apagado não volta na sincronização seguinte', async () => {
  const token = contaNova();
  const { c1, c2 } = ids();
  const dados = navegadorLogado(token, {
    contacts: [contato(c1), contato(c2)],
    deals: [],
    activities: [],
    pipeline: null,
    lastSync: '2026-11-02T09:00:00.000Z',
  });
  const crm = await abrirCRM(dados); // os dois sobem
  await crm.deleteContact(c2);
  await abrirCRM(dados); // reabre: sincroniza de novo
  expect(dados.whl_crm_v2.contacts.map((c) => c.id)).toEqual([c1]);
  // e o servidor não guarda o contato apagado
  expect(database.get('SELECT id FROM contacts WHERE id = ?', [c2])).toBeUndefined();
});

test('4. contato criado e apagado pelo painel não volta (caminho da tela)', async () => {
  const token = contaNova();
  const dados = navegadorLogado(token, undefined);
  delete dados.whl_crm_v2;
  const crm = await abrirCRM(dados);
  const a = await crm.upsertContact({
    phone: `55119${String(n).padStart(4, '0')}1111`,
    name: 'Fica',
  });
  const b = await crm.upsertContact({
    phone: `55119${String(n).padStart(4, '0')}2222`,
    name: 'Sai',
  });
  await crm.deleteContact(b.id);
  expect(crm.getContacts().map((c) => c.name)).toEqual(['Fica']); // a tela, logo depois
  await abrirCRM(dados); // reabre
  expect(dados.whl_crm_v2.contacts.map((c) => c.id)).toEqual([a.id]);
  expect(database.get('SELECT id FROM contacts WHERE id = ?', [b.id])).toBeUndefined();
});

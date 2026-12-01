/**
 * E3-8 — o módulo de Tarefas do painel (whatshybrid-extension/modules/tasks.js)
 * tem a PRÓPRIA sincronização (POST /api/v1/tasks/sync), no mesmo molde do CRM
 * (E3-6): este teste roda o tasks.js REAL num contexto isolado, contra as rotas
 * reais, com o chrome.storage persistindo entre "aberturas" do painel.
 *
 * O que não pode acontecer:
 *   1. abrir o painel apagar tarefas ou campos delas (contato, prazo, lembrete);
 *   2. tarefa criada sem internet sumir ao abrir o painel de novo;
 *   3. tarefa apagada voltar (nem ficar no servidor) — inclusive pelo caminho
 *      da tela (createTask → deleteTask).
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const { ensureDb, buildApp, database, cleanupDb } = require('./helpers/app');

const SRC_TASKS = fs.readFileSync(
  path.resolve(__dirname, '../../../whatshybrid-extension/modules/tasks.js'),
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
  const user = `user-tarefas-${n}`;
  const ws = `ws-tarefas-${n}`;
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

/** Abre o painel: tasks.js real num contexto novo, sobre o MESMO storage. */
async function abrirTarefas(dados) {
  const window = { addEventListener: nada, EventBus: { on: nada, emit: nada }, WHL_EVENTS: {} };
  const contexto = {
    window,
    chrome: {
      storage: armazenamento(dados),
      runtime: { sendMessage: async () => ({}), onMessage: { addListener: nada } },
      alarms: { create: nada, clear: nada, onAlarm: { addListener: nada } },
    },
    document: {
      addEventListener: nada,
      readyState: 'complete',
      getElementById: () => null,
      querySelector: () => null,
    },
    console: silencioso,
    fetch: fetchDoServidor,
    setInterval: () => 0,
    clearInterval: nada,
    setTimeout: () => 0,
    clearTimeout: nada,
  };
  vm.runInNewContext(SRC_TASKS, contexto, { filename: 'tasks.js' });
  await window.TasksModule.init();
  return window.TasksModule;
}

const navegadorLogado = (token, tarefas) => ({
  whl_backend_url: SERVIDOR,
  whl_backend_config: { url: SERVIDOR, token },
  ...(tarefas ? { whl_tasks_v2: tarefas } : {}),
});

// o formato que tasks.js grava (createTask)
const tarefa = (id, extra = {}) => ({
  id,
  title: `Tarefa ${id}`,
  description: '',
  type: 'call',
  priority: 'high',
  status: 'pending',
  contactPhone: '5511911112222',
  contactName: 'Ana',
  dueDate: '2026-12-10T15:00:00.000Z',
  reminderDate: '2026-12-10T14:30:00.000Z',
  reminderShown: false,
  tags: [],
  createdAt: '2026-11-01T10:00:00.000Z',
  updatedAt: '2026-11-01T10:00:00.000Z',
  completedAt: null,
  ...extra,
});

beforeAll(async () => {
  await ensureDb();
  app = buildApp({ '/api/v1/tasks': require('../../src/routes/tasks') });
  app.set('io', { to: () => ({ emit: () => {} }) }); // como no server.js
});
afterAll(() => cleanupDb());

const ids = () => ({ t1: `t1_${n}`, t2: `t2_${n}`, off: `t_offline_${n}` });

test('1. abrir o painel não apaga tarefas nem contato, prazo e lembrete', async () => {
  const token = contaNova();
  const { t1 } = ids();
  const dados = navegadorLogado(token, [tarefa(t1)]);
  await abrirTarefas(dados); // 1ª abertura: sobe
  await abrirTarefas(dados); // 2ª abertura
  const t = (dados.whl_tasks_v2 || []).find((x) => x.id === t1);
  expect(t).toBeDefined();
  expect(t.contactPhone).toBe('5511911112222');
  expect(t.contactName).toBe('Ana');
  expect(t.dueDate).toBe('2026-12-10T15:00:00.000Z');
  expect(t.reminderDate).toBe('2026-12-10T14:30:00.000Z');
});

test('2. tarefa criada sem internet não some ao abrir o painel de novo', async () => {
  const token = contaNova();
  const { t1, off } = ids();
  const dados = navegadorLogado(token, [tarefa(t1)]);
  await abrirTarefas(dados);
  dados.whl_tasks_v2.push(tarefa(off, { title: 'Criada sem internet' }));
  await abrirTarefas(dados);
  expect(dados.whl_tasks_v2.map((x) => x.id)).toEqual(expect.arrayContaining([t1, off]));
});

test('3. tarefa apagada não volta nem fica no servidor', async () => {
  const token = contaNova();
  const { t1, t2 } = ids();
  const dados = navegadorLogado(token, [tarefa(t1), tarefa(t2)]);
  const tarefas = await abrirTarefas(dados);
  await tarefas.deleteTask(t2);
  await abrirTarefas(dados);
  expect(dados.whl_tasks_v2.map((x) => x.id)).toEqual([t1]);
  expect(database.get('SELECT id FROM tasks WHERE id = ?', [t2])).toBeUndefined();
});

test('4. pelo caminho da tela: criar, apagar e reabrir', async () => {
  const token = contaNova();
  const dados = navegadorLogado(token, undefined);
  const tarefas = await abrirTarefas(dados);
  const fica = await tarefas.createTask({
    title: 'Fica',
    contactPhone: '5511933334444',
    dueDate: '2026-12-11T10:00:00.000Z',
  });
  const sai = await tarefas.createTask({ title: 'Sai' });
  await tarefas.deleteTask(sai.id);
  expect(tarefas.getTasks().map((x) => x.title)).toEqual(['Fica']);
  await abrirTarefas(dados);
  expect(dados.whl_tasks_v2.map((x) => x.id)).toEqual([fica.id]);
  expect(dados.whl_tasks_v2[0].dueDate).toBe('2026-12-11T10:00:00.000Z');
  expect(database.get('SELECT id FROM tasks WHERE id = ?', [sai.id])).toBeUndefined();
});

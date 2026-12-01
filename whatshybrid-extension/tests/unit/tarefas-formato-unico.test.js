/**
 * E3-9 — whl_tasks_v2 tem três leitores/escritores que discordavam do formato:
 *   - a tela de Tarefas (modules/tasks.js) grava uma LISTA de tarefas
 *     { id, title, status, contactPhone, dueDate, ... };
 *   - as ações rápidas do WhatsApp (modules/quick-actions-injector.js) liam
 *     `|| {}` e gravavam um MAPA { [id]: { contactId, completed, ... } } —
 *     sobre a lista, `tasks[id] = …` vira propriedade que a gravação descarta:
 *     a tarefa criada pela ação rápida sumia;
 *   - o marcador no chat (modules/task-markers-injector.js) só reconhecia
 *     contactId/completed — tarefa criada pela tela não aparecia no chat.
 * Roda o código REAL de cada um.
 */
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { test } = require('../_harness');

const ler = (f) => fs.readFileSync(path.join(__dirname, '../../modules', f), 'utf8');
const QUICK = ler('quick-actions-injector.js');
const TASKS = ler('tasks.js');
const MARKERS = ler('task-markers-injector.js');
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const daqui = (v) => clone(v); // tira do reino do vm (deepStrictEqual compara protótipos)
const nada = () => {};

function armazenamento(dados) {
  const responder = (valor, cb) => (typeof cb === 'function' ? (cb(valor), undefined) : Promise.resolve(valor));
  return {
    local: {
      get: (k, cb) => {
        const out = {};
        for (const c of [].concat(k)) if (c in dados) out[c] = clone(dados[c]);
        return responder(out, cb);
      },
      // como o chrome.storage: serializa — propriedade fora dos índices de uma lista se perde
      set: (obj, cb) => {
        for (const [c, v] of Object.entries(obj)) dados[c] = clone(v);
        return responder(undefined, cb);
      },
    },
    onChanged: { addListener: nada },
  };
}

function trecho(src, de, ate) {
  const i = src.indexOf(de);
  const j = src.indexOf(ate, i + 1);
  assert.ok(i >= 0 && j > i, `trecho não encontrado: ${de}`);
  return src.slice(i, j);
}

function acoesRapidas(dados) {
  const ctx = vm.createContext({
    chrome: { storage: armazenamento(dados) },
    window: { EventBus: { emit: nada } },
    showToast: nada,
    console: { log: nada, warn: nada, error: nada },
    Date,
  });
  const src = trecho(QUICK, '    async function createTask(chatId, title) {', '    async function setLabel(chatId, labelId) {');
  vm.runInContext(`${src}\nthis.createTask = createTask; this.setFollowUp = setFollowUp;`, ctx);
  return ctx;
}

async function telaDeTarefas(dados) {
  const window = { addEventListener: nada, EventBus: { on: nada, emit: nada }, WHL_EVENTS: {} };
  vm.runInNewContext(TASKS, {
    window,
    chrome: {
      storage: armazenamento(dados),
      runtime: { sendMessage: async () => ({}), onMessage: { addListener: nada } },
      alarms: { create: nada, clear: nada, onAlarm: { addListener: nada } },
    },
    document: { addEventListener: nada, readyState: 'complete', getElementById: () => null, querySelector: () => null },
    console: { log: nada, info: nada, warn: nada, error: nada, debug: nada },
    fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    setInterval: () => 0,
    clearInterval: nada,
    setTimeout: () => 0,
    clearTimeout: nada,
  });
  await window.TasksModule.init();
  return window.TasksModule;
}

function marcador(tarefas, settings = {}) {
  const ctx = vm.createContext({ tasks: tarefas, settings, Date });
  const src = trecho(MARKERS, '    function getTasksForChat(chatId) {', '    // MARKERS');
  vm.runInContext(`${src}\nthis.getTasksForChat = getTasksForChat; this.getOverdueTasks = getOverdueTasks;`, ctx);
  const f = ctx.getTasksForChat;
  f.atrasadas = ctx.getOverdueTasks;
  return f;
}

// o que a tela de Tarefas grava (tasks.js#createTask)
const DA_TELA = {
  id: 'task_tela',
  title: 'Enviar proposta',
  type: 'follow_up',
  priority: 'high',
  status: 'pending',
  contactPhone: '5511911112222',
  contactName: 'Ana',
  dueDate: '2026-12-10T15:00:00.000Z',
  createdAt: '2026-11-01T10:00:00.000Z',
  updatedAt: '2026-11-01T10:00:00.000Z',
};
const CHAT = '5511911112222@c.us';

test('E3-9: ação rápida "criar tarefa" grava na lista da tela de Tarefas (não some)', async () => {
  const dados = { whl_tasks_v2: [DA_TELA] };
  await acoesRapidas(dados).createTask(CHAT, 'Ligar amanhã');
  assert.ok(Array.isArray(dados.whl_tasks_v2), 'deixou de ser lista: ' + JSON.stringify(dados.whl_tasks_v2));
  assert.deepStrictEqual(dados.whl_tasks_v2.map((t) => t.title), ['Enviar proposta', 'Ligar amanhã']);
});

test('E3-9: ação rápida "follow-up" grava na lista e a tela de Tarefas mostra', async () => {
  const dados = { whl_tasks_v2: [DA_TELA] };
  await acoesRapidas(dados).setFollowUp(CHAT, 60 * 60 * 1000);
  const tela = await telaDeTarefas(dados);
  const nova = tela.getTasks().find((t) => t.title === 'Follow-up programado');
  assert.ok(nova, 'a tela de Tarefas não mostra o follow-up: ' + JSON.stringify(tela.getTasks().map((t) => t.title)));
  assert.strictEqual(nova.status, 'pending');
  assert.strictEqual(nova.contactPhone, '5511911112222');
});

test('E3-9: a tela de Tarefas abre com o mapa gravado pelas versões antigas das ações rápidas', async () => {
  const dados = {
    whl_tasks_v2: {
      task_antiga: { id: 'task_antiga', title: 'Antiga', contactId: CHAT, type: 'follow_up', priority: 'medium', completed: false, createdAt: '2026-11-01T10:00:00.000Z' },
    },
  };
  const tela = await telaDeTarefas(dados);
  assert.deepStrictEqual(daqui(tela.getTasks()).map((t) => t.title), ['Antiga']);
});

test('E3-9: o marcador no chat mostra a tarefa criada pela tela de Tarefas', () => {
  const doChat = marcador([DA_TELA])(CHAT);
  assert.deepStrictEqual(daqui(doChat).map((t) => t.id), ['task_tela']);
  const soPendentes = marcador([{ ...DA_TELA, status: 'completed' }], { showOnlyPending: true })(CHAT);
  assert.deepStrictEqual(daqui(soPendentes), [], 'mostrou tarefa concluída com "só pendentes"');
  const vencida = { ...DA_TELA, dueDate: '2020-01-01T00:00:00.000Z' };
  assert.strictEqual(marcador([]).atrasadas([vencida]).length, 1);
  assert.strictEqual(marcador([]).atrasadas([{ ...vencida, status: 'completed' }]).length, 0, 'concluída contada como atrasada');
});

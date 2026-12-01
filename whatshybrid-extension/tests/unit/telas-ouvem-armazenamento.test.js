/**
 * E3-10 — quem guarda o dado em memória tem de ouvir o chrome.storage.
 *
 * O dado chega por outro caminho o tempo todo: a restauração do
 * DataSyncManager (aba do WhatsApp) traz o que o outro computador gravou; as
 * ações rápidas gravam tarefas. Um dono que não ouve fica com a cópia velha
 * na memória: a tela não mostra o que chegou e a próxima gravação dele apaga
 * — e a junção em três vias (E3-3) entende essa gravação como exclusão
 * intencional e a leva aos outros computadores. No Autopilot é pior: a
 * conversa bloqueada no outro computador continua recebendo resposta.
 *
 * Roda o código REAL de cada dono sobre um chrome.storage compartilhado que,
 * como o do Chrome, avisa todas as páginas da extensão a cada gravação.
 */
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { test } = require('../_harness');
const { makeEnv, loadAutopilot } = require('./_autopilot-env');

const ler = (f) => fs.readFileSync(path.join(__dirname, '../../modules', f), 'utf8');
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const daqui = (v) => clone(v);
const nada = () => {};
const tique = () => new Promise((r) => setTimeout(r, 15));

/** chrome.storage.local compartilhado + onChanged (assíncrono, para todos). */
function armazenamento(inicial) {
  const dados = clone(inicial);
  const ouvintes = [];
  const responder = (valor, cb) => (typeof cb === 'function' ? (cb(valor), undefined) : Promise.resolve(valor));
  const local = {
    get: (k, cb) => {
      const chaves = k == null ? Object.keys(dados) : Array.isArray(k) ? k : typeof k === 'string' ? [k] : Object.keys(k);
      const out = {};
      for (const c of chaves) if (c in dados) out[c] = clone(dados[c]);
      return responder(out, cb);
    },
    set: (obj, cb) => {
      const mudancas = {};
      for (const [c, v] of Object.entries(obj)) {
        mudancas[c] = { oldValue: clone(dados[c]), newValue: clone(v) };
        dados[c] = clone(v);
      }
      setImmediate(() => ouvintes.forEach((f) => f(clone(mudancas), 'local')));
      return responder(undefined, cb);
    },
    remove: (k, cb) => {
      for (const c of [].concat(k)) delete dados[c];
      return responder(undefined, cb);
    },
  };
  return {
    dados,
    storage: { local, session: local, onChanged: { addListener: (f) => ouvintes.push(f), removeListener: nada } },
  };
}

function carregar(arquivo, storage, extras = {}) {
  const window = { addEventListener: nada, EventBus: { on: nada, emit: nada }, WHL_EVENTS: {}, ...extras };
  vm.runInNewContext(ler(arquivo), {
    window,
    chrome: {
      storage,
      runtime: { sendMessage: async () => ({}), onMessage: { addListener: nada } },
      alarms: { create: nada, clear: nada, onAlarm: { addListener: nada } },
    },
    document: { addEventListener: nada, readyState: 'complete', getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
    console: { log: nada, info: nada, warn: nada, error: nada, debug: nada },
    fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    setInterval: () => 0,
    clearInterval: nada,
    setTimeout: (fn) => (typeof fn === 'function' ? setImmediate(fn) : 0),
    clearTimeout: nada,
  });
  return window;
}

test('E3-10: Tarefas — o que a restauração trouxe não some na próxima gravação do painel', async () => {
  const s = armazenamento({ whl_tasks_v2: [{ id: 't1', title: 'Daqui', status: 'pending' }] });
  const tela = carregar('tasks.js', s.storage).TasksModule;
  await tela.init();
  // a restauração (aba do WhatsApp) traz a tarefa do outro computador
  await s.storage.local.set({ whl_tasks_v2: [...s.dados.whl_tasks_v2, { id: 't_outro', title: 'Do outro', status: 'pending' }] });
  await tique();
  assert.deepStrictEqual(daqui(tela.getTasks()).map((t) => t.id).sort(), ['t1', 't_outro'], 'a tela não mostra o que chegou');
  await tela.createTask({ title: 'Nova' });
  assert.deepStrictEqual(s.dados.whl_tasks_v2.map((t) => t.title).sort(), ['Daqui', 'Do outro', 'Nova']);
});

test('E3-10: Equipe do painel — membro que chegou não some ao cadastrar outro', async () => {
  const s = armazenamento({ whl_team_simple_v1: { members: [{ id: 'm1', name: 'Bia', phone: '5511988887777' }], senderName: 'Loja', totalSent: 0 } });
  const equipe = carregar('team-system-simple.js', s.storage).teamSystem;
  await tique(); // carrega sozinho
  const atual = s.dados.whl_team_simple_v1;
  await s.storage.local.set({ whl_team_simple_v1: { ...atual, members: [...atual.members, { id: 'm_outro', name: 'Caio', phone: '5511966665555' }] } });
  await tique();
  await equipe.addMember('Duda', '5511955554444');
  assert.deepStrictEqual(s.dados.whl_team_simple_v1.members.map((m) => m.name).sort(), ['Bia', 'Caio', 'Duda']);
});

test('E3-10: Equipe (papéis) — membro que chegou não some ao cadastrar outro', async () => {
  const s = armazenamento({
    whl_team_system_v1: { currentUser: null, members: [{ id: 'default_user', name: 'Usuário Principal', role: 'admin' }], assignments: {}, notes: {}, statistics: {} },
  });
  const equipe = carregar('team-system.js', s.storage).TeamSystem;
  await equipe.init();
  const atual = s.dados.whl_team_system_v1;
  await s.storage.local.set({ whl_team_system_v1: { ...atual, members: [...atual.members, { id: 'm_outro', name: 'Caio', role: 'agent' }] } });
  await tique();
  await equipe.addMember('Duda', 'duda@example.com', 'agent');
  assert.deepStrictEqual(s.dados.whl_team_system_v1.members.map((m) => m.name).sort(), ['Caio', 'Duda', 'Usuário Principal']);
});

function autopilotSobre(s) {
  const env = makeEnv();
  env.chrome.storage = s.storage;
  loadAutopilot(env);
  return env;
}

test('E3-10: Autopilot — conversa bloqueada no outro computador passa a valer sem recarregar', async () => {
  const s = armazenamento({ whl_autopilot_blacklist: ['5511911110000@c.us'] });
  const env = autopilotSobre(s);
  try {
    await tique();
    await s.storage.local.set({ whl_autopilot_blacklist: ['5511911110000@c.us', '5511977776666@c.us'] });
    await tique();
    assert.ok(
      env.window.AutopilotV2.getBlacklist().includes('5511977776666@c.us'),
      'o autopiloto continua respondendo a conversa bloqueada: ' + JSON.stringify(env.window.AutopilotV2.getBlacklist())
    );
  } finally {
    env.restore();
  }
});

test('E3-10: Autopilot — ajuste que chegou não é desfeito pelo próximo ajuste local', async () => {
  const s = armazenamento({ whl_autopilot_config: { MAX_RESPONSES_PER_HOUR: 30, DELAY_BETWEEN_CHATS: 10000 } });
  const env = autopilotSobre(s);
  try {
    await tique();
    await s.storage.local.set({ whl_autopilot_config: { ...s.dados.whl_autopilot_config, MAX_RESPONSES_PER_HOUR: 7 } });
    await tique();
    assert.strictEqual(env.window.AutopilotV2.getConfig().MAX_RESPONSES_PER_HOUR, 7, 'o autopiloto segue com o limite antigo');
    env.window.AutopilotV2.setConfig({ DELAY_BETWEEN_CHATS: 4321 });
    await tique();
    assert.strictEqual(s.dados.whl_autopilot_config.MAX_RESPONSES_PER_HOUR, 7, 'o ajuste local desfez o que chegou');
    assert.strictEqual(s.dados.whl_autopilot_config.DELAY_BETWEEN_CHATS, 4321);
  } finally {
    env.restore();
  }
});

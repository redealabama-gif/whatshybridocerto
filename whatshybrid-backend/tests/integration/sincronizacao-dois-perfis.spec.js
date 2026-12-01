/**
 * E3-2 — Sincronização entre dois computadores, com o formato REAL de cada
 * módulo obrigatório.
 *
 * Os testes de persistência anteriores (audit/harness/persistencia-*) sobem e
 * baixam dado sintético por HTTP. Este roda o data-sync-manager.js DA EXTENSÃO
 * (o arquivo real) em dois contextos isolados — "perfil A" e "perfil B", cada
 * um com o seu chrome.storage — contra as rotas reais de /api/v1/sync, e usa
 * os dados no formato que cada módulo grava (crm.js, quick-actions-injector.js,
 * quick-commands.js, team-system.js, smartbot-autopilot-v2.js).
 *
 * Para cada um dos módulos obrigatórios (os 7 e, desde a E3-11, a equipe do
 * painel — team_simple):
 *   1. ida e volta: o que A grava, B recebe igual;
 *   2. exclusão: o que A apaga não volta (nem em A nem em B);
 *   3. adições simultâneas: A e B acrescentam coisas diferentes — as duas ficam;
 *   4. edições simultâneas em itens diferentes — as duas ficam;
 *   5. (E3-4) relógio de um computador adiantado não perde nem esconde dado;
 *   6. (E3-4) duas gravações no mesmo milissegundo do servidor ainda são conflito;
 *   7. (E3-5) atualização: o dado local de antes da versão nova (sem "base")
 *      não se perde na 1ª sincronização — recebendo primeiro ou enviando primeiro;
 *   8. (E3-12) mudanças em módulos diferentes ao mesmo tempo: nenhuma fica
 *      para trás.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const { ensureDb, buildApp, database, cleanupDb } = require('./helpers/app');

const SRC_DSM = fs.readFileSync(
  path.resolve(__dirname, '../../../whatshybrid-extension/modules/data-sync-manager.js'),
  'utf8'
);
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const nada = () => {};
const silencioso = { log: nada, info: nada, warn: nada, error: nada, debug: nada };

let app;
let n = 0;

/** Relógio de um computador `desvio` ms à frente (ou atrás) do servidor. */
function relogioDesviado(desvio) {
  const Real = Date;
  return class extends Real {
    constructor(...args) {
      if (args.length === 0) super(Real.now() + desvio);
      else super(...args);
    }
    static now() {
      return Real.now() + desvio;
    }
  };
}

/** Um "computador": o data-sync-manager.js real com o próprio chrome.storage. */
function perfil(token, desvio = 0, { timers = false } = {}) {
  const armazenamento = {};
  const chrome = {
    storage: {
      local: {
        get: async (k) => {
          const chaves = Array.isArray(k) ? k : typeof k === 'string' ? [k] : Object.keys(k || {});
          const out = {};
          for (const c of chaves) if (c in armazenamento) out[c] = clone(armazenamento[c]);
          return out;
        },
        set: async (obj) => {
          for (const [c, v] of Object.entries(obj)) armazenamento[c] = clone(v);
        },
        remove: async (k) => {
          for (const c of [].concat(k)) delete armazenamento[c];
        },
      },
      onChanged: { addListener: nada },
    },
    runtime: { sendMessage: async () => ({}) },
  };
  const window = {
    addEventListener: nada,
    EventBus: { on: nada, once: nada, emit: nada },
    BackendClient: {
      isConnected: () => true,
      request: async (caminho, opts = {}) => {
        let r = request(app)
          [(opts.method || 'GET').toLowerCase()](caminho)
          .set('Authorization', `Bearer ${token}`);
        if (opts.body) r = r.send(opts.body);
        return (await r).body;
      },
    },
  };
  const contexto = {
    window,
    chrome,
    // 'loading' e nenhum DOMContentLoaded: o módulo não se inicia sozinho
    // (sem timers); o teste chama syncModule/restoreFromBackend direto.
    document: { readyState: 'loading', addEventListener: nada },
    console: silencioso,
    // timers: os agendamentos do módulo rodam (comprimidos a 20 ms)
    setTimeout: timers ? (fn, ms) => setTimeout(fn, Math.min(ms || 0, 20)) : () => 0,
    clearTimeout: timers ? (t) => clearTimeout(t) : nada,
    setInterval: () => 0,
    clearInterval: nada,
    ...(desvio ? { Date: relogioDesviado(desvio) } : {}),
  };
  vm.runInNewContext(SRC_DSM, contexto, { filename: 'data-sync-manager.js' });
  const dsm = window.DataSyncManager;
  return {
    ler: (chave) => clone(armazenamento[chave]),
    gravar: (chave, valor) => {
      armazenamento[chave] = clone(valor);
    },
    enviar: (modulo) => dsm.syncModule(modulo),
    receber: () => dsm.restoreFromBackend(),
  };
}

// ── os 7 módulos, no formato que cada um grava ──────────────────────────────
const agora = () => new Date(Date.now() + n++).toISOString();
const contato = (id, nome) => ({
  id,
  phone: `5511${id.length}0000000`,
  name: nome,
  email: '',
  company: '',
  notes: '',
  tags: [],
  stage: 'new',
  source: 'manual',
  createdAt: agora(),
  updatedAt: agora(),
});
// o formato que modules/tasks.js (a tela de Tarefas, dona da chave) grava
const tarefa = (id, titulo) => ({
  id,
  title: titulo,
  description: '',
  type: 'follow_up',
  priority: 'medium',
  status: 'pending',
  contactPhone: '5511900000000',
  contactName: null,
  dueDate: null,
  reminderDate: null,
  reminderShown: false,
  tags: [],
  createdAt: agora(),
  updatedAt: agora(),
  completedAt: null,
});

const MODULOS = {
  crm: {
    chave: 'whl_crm_v2',
    base: () => ({
      contacts: [contato('contact_1', 'Ana')],
      deals: [],
      activities: [],
      pipeline: {},
      lastSync: agora(),
    }),
    ids: (d) => d.contacts.map((c) => c.id),
    tirar: (d, id) => ({
      ...d,
      contacts: d.contacts.filter((c) => c.id !== id),
      lastSync: agora(),
    }),
    por: (d, id) => ({
      ...d,
      contacts: [...d.contacts, contato(id, `Contato ${id}`)],
      lastSync: agora(),
    }),
    editar: (d, id, valor) => ({
      ...d,
      contacts: d.contacts.map((c) =>
        c.id === id ? { ...c, notes: valor, updatedAt: agora() } : c
      ),
      lastSync: agora(),
    }),
    valor: (d, id) => (d.contacts.find((c) => c.id === id) || {}).notes,
  },
  tasks: {
    // LISTA (modules/tasks.js). As ações rápidas gravavam mapa até a E3-9.
    chave: 'whl_tasks_v2',
    base: () => [tarefa('task_1', 'Ligar')],
    ids: (d) => d.map((t) => t.id),
    tirar: (d, id) => d.filter((t) => t.id !== id),
    por: (d, id) => [...d, tarefa(id, `Tarefa ${id}`)],
    editar: (d, id, valor) => d.map((t) => (t.id === id ? { ...t, title: valor } : t)),
    valor: (d, id) => (d.find((t) => t.id === id) || {}).title,
  },
  labels: {
    // labels.js, crm.js, crm/crm.js e label-button-injector.js gravam um OBJETO:
    // { labels, contactLabels, settings, lastUpdated } (labels.js carimba
    // lastUpdated a cada gravação).
    chave: 'whl_labels_v2',
    base: () => ({
      labels: [{ id: 'label_1', name: 'VIP', color: '#f00', icon: '⭐' }],
      contactLabels: { '5511911110000@c.us': ['label_1'] },
      settings: { showInChatList: true, showColors: true, showIcons: true },
      lastUpdated: Date.now() + n++,
    }),
    ids: (d) => d.labels.map((l) => l.id),
    tirar: (d, id) => ({
      ...d,
      labels: d.labels.filter((l) => l.id !== id),
      lastUpdated: Date.now() + n++,
    }),
    por: (d, id) => ({
      ...d,
      labels: [...d.labels, { id, name: `Etiqueta ${id}`, color: '#00f', icon: '🏷️' }],
      lastUpdated: Date.now() + n++,
    }),
    editar: (d, id, valor) => ({
      ...d,
      labels: d.labels.map((l) => (l.id === id ? { ...l, name: valor } : l)),
      lastUpdated: Date.now() + n++,
    }),
    valor: (d, id) => (d.labels.find((l) => l.id === id) || {}).name,
  },
  quick_replies: {
    // quick-commands.js: { trigger, text, category, emoji } — sem id
    chave: 'whl_quick_commands_v1',
    base: () => [
      { trigger: 'oi', text: 'Olá! Como posso ajudar?', category: 'geral', emoji: '👋' },
    ],
    ids: (d) => d.map((c) => c.trigger),
    tirar: (d, id) => d.filter((c) => c.trigger !== id),
    por: (d, id) => [...d, { trigger: id, text: `Resposta ${id}`, category: 'geral', emoji: '💬' }],
    editar: (d, id, valor) => d.map((c) => (c.trigger === id ? { ...c, text: valor } : c)),
    valor: (d, id) => (d.find((c) => c.trigger === id) || {}).text,
  },
  team: {
    chave: 'whl_team_system_v1',
    base: () => ({
      currentUser: null,
      members: [{ id: 'm1', name: 'Bia', email: 'bia@example.com', role: 'agent' }],
      assignments: {},
      notes: {},
      statistics: {},
      initialized: true,
    }),
    ids: (d) => d.members.map((m) => m.id),
    tirar: (d, id) => ({ ...d, members: d.members.filter((m) => m.id !== id) }),
    por: (d, id) => ({
      ...d,
      members: [
        ...d.members,
        { id, name: `Pessoa ${id}`, email: `${id}@example.com`, role: 'agent' },
      ],
    }),
    editar: (d, id, valor) => ({
      ...d,
      members: d.members.map((m) => (m.id === id ? { ...m, role: valor } : m)),
    }),
    valor: (d, id) => (d.members.find((m) => m.id === id) || {}).role,
  },
  team_simple: {
    // a tela "Sistema de Equipe" do painel (team-system-simple.js#addMember)
    chave: 'whl_team_simple_v1',
    base: () => ({
      members: [
        {
          id: 'member_1',
          name: 'Bia',
          phone: '5511988887777',
          selected: false,
          messagesSent: 0,
          addedAt: 1,
        },
      ],
      senderName: 'Loja',
      totalSent: 0,
    }),
    ids: (d) => d.members.map((m) => m.id),
    tirar: (d, id) => ({ ...d, members: d.members.filter((m) => m.id !== id) }),
    por: (d, id) => ({
      ...d,
      members: [
        ...d.members,
        {
          id,
          name: `Pessoa ${id}`,
          phone: `55119${id.length}${n}`,
          selected: false,
          messagesSent: 0,
          addedAt: 2,
        },
      ],
    }),
    editar: (d, id, valor) => ({
      ...d,
      members: d.members.map((m) => (m.id === id ? { ...m, name: valor } : m)),
    }),
    valor: (d, id) => (d.members.find((m) => m.id === id) || {}).name,
  },
  autopilot_config: {
    // o snapshot de persistConfig (smartbot-autopilot-v2.js, PERSISTED_KEYS) —
    // `enabled` nunca é gravado. As chaves reais são fixas: "acrescentar" e
    // "apagar" aqui usam chaves extras para testar a junção de objeto plano;
    // "editar" muda as chaves reais.
    chave: 'whl_autopilot_config',
    base: () => ({
      SKIP_GROUPS: true,
      MAX_RESPONSES_PER_HOUR: 30,
      DELAY_BETWEEN_CHATS: 10000,
      WORKING_HOURS: { enabled: false, start: 8, end: 22 },
      minConfidence: 85,
      minConfidenceLowStakes: 70,
      requireCopilotMode: true,
      useConfidenceSystem: true,
    }),
    ids: (d) => Object.keys(d),
    tirar: (d, id) => {
      const c = { ...d };
      delete c[id];
      return c;
    },
    por: (d, id) => ({ ...d, [id]: `valor ${id}` }),
    editar: (d, id, valor) => ({ ...d, [id]: valor }),
    valor: (d, id) => d[id],
  },
  autopilot_blacklist: {
    chave: 'whl_autopilot_blacklist',
    base: () => ['5511911110000@c.us'],
    ids: (d) => d,
    tirar: (d, id) => d.filter((x) => x !== id),
    por: (d, id) => [...d, id],
    editar: null, // lista de ids: não há "editar"
    valor: null,
  },
};

/** Uma conta nova; devolve o token. */
function contaNova() {
  n += 1;
  const user = `user-sync-${n}`;
  const ws = `ws-sync-${n}`;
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

/** A e B começam com o mesmo dado sincronizado (A grava, B recebe). */
async function parDeComputadores(modulo, { relogioA = 0, relogioB = 0 } = {}) {
  const token = contaNova();
  const A = perfil(token, relogioA);
  const B = perfil(token, relogioB);
  const m = MODULOS[modulo];
  A.gravar(m.chave, m.base());
  await A.enviar(modulo);
  await B.receber();
  return { A, B, m };
}

beforeAll(async () => {
  await ensureDb();
  app = buildApp({ '/api/v1/sync': require('../../src/routes/sync') });
});
afterAll(() => cleanupDb());

const NOMES = Object.keys(MODULOS);

describe('1. ida e volta: o que A grava, B recebe igual', () => {
  test.each(NOMES)('%s', async (modulo) => {
    const { A, B, m } = await parDeComputadores(modulo);
    expect(B.ler(m.chave)).toEqual(A.ler(m.chave));
  });
});

describe('2. exclusão: o que A apaga não volta', () => {
  test.each(NOMES)('%s', async (modulo) => {
    const { A, B, m } = await parDeComputadores(modulo);
    const alvo = m.ids(A.ler(m.chave))[0];
    // A apaga e envia; B, que ainda tem o item, mexe em outra coisa e envia
    A.gravar(m.chave, m.tirar(A.ler(m.chave), alvo));
    await A.enviar(modulo);
    B.gravar(m.chave, m.por(B.ler(m.chave), `novo_b_${n}`));
    await B.enviar(modulo);
    await A.receber();
    await B.receber();
    expect(m.ids(A.ler(m.chave))).not.toContain(alvo);
    expect(m.ids(B.ler(m.chave))).not.toContain(alvo);
  });
});

describe('3. adições simultâneas: o que A e B acrescentam fica', () => {
  test.each(NOMES)('%s', async (modulo) => {
    const { A, B, m } = await parDeComputadores(modulo);
    const deA = `novo_a_${n}`;
    const deB = `novo_b_${n}`;
    A.gravar(m.chave, m.por(A.ler(m.chave), deA));
    B.gravar(m.chave, m.por(B.ler(m.chave), deB));
    await A.enviar(modulo);
    await B.enviar(modulo);
    await A.receber();
    await B.receber();
    for (const p of [A, B]) {
      expect(m.ids(p.ler(m.chave))).toEqual(expect.arrayContaining([deA, deB]));
    }
  });
});

describe('4. edições simultâneas em itens diferentes: as duas ficam', () => {
  test.each(NOMES.filter((k) => MODULOS[k].editar))('%s', async (modulo) => {
    const { A, B, m } = await parDeComputadores(modulo);
    // um segundo item em comum, para cada lado editar um
    const segundo = `item2_${n}`;
    A.gravar(m.chave, m.por(A.ler(m.chave), segundo));
    await A.enviar(modulo);
    await B.receber();
    const [primeiro] = m.ids(A.ler(m.chave));
    A.gravar(m.chave, m.editar(A.ler(m.chave), primeiro, 'editado em A'));
    B.gravar(m.chave, m.editar(B.ler(m.chave), segundo, 'editado em B'));
    await A.enviar(modulo);
    await B.enviar(modulo);
    await A.receber();
    await B.receber();
    for (const p of [A, B]) {
      expect(m.valor(p.ler(m.chave), primeiro)).toBe('editado em A');
      expect(m.valor(p.ler(m.chave), segundo)).toBe('editado em B');
    }
  });
});

const DEZ_MIN = 10 * 60 * 1000;

describe('5. relógio do computador adiantado não perde nem esconde dado', () => {
  test.each(NOMES)('%s — A adiantado: o que B acrescentou antes não some', async (modulo) => {
    const { A, B, m } = await parDeComputadores(modulo, { relogioA: DEZ_MIN });
    const deA = `novo_a_${n}`;
    const deB = `novo_b_${n}`;
    B.gravar(m.chave, m.por(B.ler(m.chave), deB));
    await B.enviar(modulo);
    A.gravar(m.chave, m.por(A.ler(m.chave), deA));
    await A.enviar(modulo);
    await A.receber();
    await B.receber();
    for (const p of [A, B]) {
      expect(m.ids(p.ler(m.chave))).toEqual(expect.arrayContaining([deA, deB]));
    }
  });

  test.each(NOMES)('%s — B adiantado: B recebe o que A acrescentou', async (modulo) => {
    const { A, B, m } = await parDeComputadores(modulo, { relogioB: DEZ_MIN });
    const deA = `novo_a_${n}`;
    A.gravar(m.chave, m.por(A.ler(m.chave), deA));
    await A.enviar(modulo);
    await B.receber();
    expect(m.ids(B.ler(m.chave))).toContain(deA);
  });
});

describe('6. duas gravações no mesmo milissegundo do servidor ainda são conflito', () => {
  test.each(NOMES)('%s', async (modulo) => {
    // relógio do servidor parado (ou voltando, como num ajuste de NTP)
    const parado = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      const { A, B, m } = await parDeComputadores(modulo);
      const deA = `novo_a_${n}`;
      const deB = `novo_b_${n}`;
      B.gravar(m.chave, m.por(B.ler(m.chave), deB));
      await B.enviar(modulo);
      A.gravar(m.chave, m.por(A.ler(m.chave), deA));
      await A.enviar(modulo);
      await A.receber();
      await B.receber();
      for (const p of [A, B]) {
        expect(m.ids(p.ler(m.chave))).toEqual(expect.arrayContaining([deA, deB]));
      }
    } finally {
      parado.mockRestore();
    }
  });
});

describe('7. atualização: dado local de antes da versão nova não se perde (1ª sincronização, sem base)', () => {
  /**
   * B já está na versão nova e sincronizou um item que só ele tem. A acabou de
   * atualizar: tem no navegador um item que só ele tem e nenhuma "base" (a
   * versão antiga não guardava). Os dois itens têm de sobreviver nos dois.
   */
  async function cenario(modulo, aPrimeiro) {
    const token = contaNova();
    const m = MODULOS[modulo];
    const deB = `remoto_b_${n}`;
    const deA = `local_a_${n}`;
    const B = perfil(token);
    B.gravar(m.chave, m.por(m.base(), deB));
    await B.enviar(modulo);
    const A = perfil(token);
    A.gravar(m.chave, m.por(m.base(), deA));
    await aPrimeiro(A, modulo);
    await A.receber();
    await B.receber();
    for (const p of [A, B]) {
      expect(m.ids(p.ler(m.chave))).toEqual(expect.arrayContaining([deA, deB]));
    }
  }

  test.each(NOMES)('%s — A recebe primeiro (início da extensão)', (modulo) =>
    cenario(modulo, (A) => A.receber())
  );

  test.each(NOMES)('%s — A envia primeiro (servidor fora do ar no início)', (modulo) =>
    cenario(modulo, (A, mod) => A.enviar(mod))
  );
});

describe('8. mudanças em módulos diferentes ao mesmo tempo: nenhuma fica para trás', () => {
  test.each(NOMES.filter((k) => k !== 'crm'))('crm + %s', async (modulo) => {
    // a tela grava contato e, no mesmo instante, outro dado: os dois envios
    // (o debounce de cada módulo) disparam juntos
    const token = contaNova();
    const A = perfil(token, 0, { timers: true });
    const m = MODULOS[modulo];
    A.gravar(MODULOS.crm.chave, MODULOS.crm.base());
    A.gravar(m.chave, m.base());
    await Promise.all([A.enviar('crm'), A.enviar(modulo)]);
    const servidor =
      m.chave === 'whl_labels_v2'
        ? 'crm_labels'
        : m.chave === 'whl_quick_commands_v1'
          ? 'templates'
          : modulo;
    let dado = null;
    for (let i = 0; i < 50 && !dado; i++) {
      const r = await request(app)
        .get(`/api/v1/sync/${servidor}/download`)
        .set('Authorization', `Bearer ${token}`);
      dado = r.body.data;
      if (!dado) await new Promise((ok) => setTimeout(ok, 20));
    }
    expect(dado).toEqual(A.ler(m.chave));
  });
});

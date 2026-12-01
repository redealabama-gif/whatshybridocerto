/**
 * E3-7 — a página avulsa do CRM (crm/crm.html → crm/crm.js) não pode apagar,
 * ao salvar, o que outros módulos guardam nas mesmas chaves, nem trocar os
 * contatos daqui pela cópia parcial do servidor.
 *
 * whl_crm_v2 também guarda as atividades (modules/crm.js) e o carimbo lastSync
 * que o painel usa para reconhecer a própria escrita; whl_labels_v2 guarda as
 * preferências (settings) e o carimbo lastUpdated de labels.js. O servidor
 * (/api/v1/crm/sync) devolve contatos sem observações e empresa, e não apaga.
 *
 * Roda saveData e syncWithBackend REAIS, extraídas do crm/crm.js.
 */
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { test } = require('../_harness');

const SRC = fs.readFileSync(path.join(__dirname, '../../crm/crm.js'), 'utf8');

function funcoesReais() {
  const inicio = SRC.indexOf('    async function saveData()');
  const fim = SRC.indexOf('    // WHATSAPP - COMUNICAÇÃO CORRIGIDA');
  assert.ok(inicio > 0 && fim > inicio, 'saveData/syncWithBackend não encontradas em crm/crm.js');
  return SRC.slice(inicio, fim).replace(/\n\s*\/\/ =+\s*$/, '\n');
}

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

function montar({ armazenado, respostaDoServidor }) {
  const dados = clone(armazenado);
  const chamadas = [];
  const local = {
    get: (k, cb) => {
      const out = {};
      for (const c of [].concat(k)) if (c in dados) out[c] = clone(dados[c]);
      if (typeof cb === 'function') return cb(out);
      return Promise.resolve(out);
    },
    set: (obj, cb) => {
      for (const [c, v] of Object.entries(obj)) dados[c] = clone(v);
      if (typeof cb === 'function') return cb();
      return Promise.resolve();
    },
  };
  const crm = dados.whl_crm_v2 || {};
  const etiquetas = dados.whl_labels_v2 || {};
  const ctx = vm.createContext({
    STORAGE_KEY: 'whl_crm_v2',
    LABELS_KEY: 'whl_labels_v2',
    state: {
      contacts: clone(crm.contacts) || [],
      deals: clone(crm.deals) || [],
      pipeline: clone(crm.pipeline) || { stages: [] },
      labels: clone(etiquetas.labels) || [],
      contactLabels: clone(etiquetas.contactLabels) || {},
    },
    chrome: { storage: { local } },
    fetch: async (url, opts) => {
      chamadas.push({ url, method: (opts && opts.method) || 'GET' });
      if (url.endsWith('/api/v1/crm/sync')) {
        return { ok: true, status: 200, json: async () => clone(respostaDoServidor) };
      }
      return { ok: true, status: 200, json: async () => ({ message: 'ok' }) };
    },
    showToast: () => {},
    console: { log() {}, warn() {}, error() {} },
  });
  vm.runInContext(`${funcoesReais()}\nthis.__saveData = saveData;`, ctx);
  return { ctx, dados, chamadas };
}

/** deleteContact real da página, no mesmo contexto (usa saveData). */
function comExclusao(montado, contato) {
  const inicio = SRC.indexOf('    async function deleteContact()');
  const fim = SRC.indexOf('    function editContact(');
  assert.ok(inicio > 0 && fim > inicio, 'deleteContact não encontrada em crm/crm.js');
  Object.assign(montado.ctx, {
    currentEditingContact: contato,
    confirm: () => true,
    closeModal: () => {
      montado.ctx.currentEditingContact = null;
    },
    renderKanban: () => {},
    updateStats: () => {},
  });
  vm.runInContext(`${SRC.slice(inicio, fim)}\nthis.__deleteContact = deleteContact;`, montado.ctx);
  return montado;
}

const esperar = () => new Promise((r) => setTimeout(r, 20)); // a sincronização roda em segundo plano

const ARMAZENADO = {
  whl_backend_url: 'http://servidor.teste',
  whl_backend_config: { url: 'http://servidor.teste', token: 'tok' },
  whl_crm_v2: {
    contacts: [
      { id: 'cA', phone: '5511911110001', name: 'Ana', company: 'Loja Azul', notes: 'Prefere PIX', stage: 'new' },
      { id: 'cB', phone: '5511911110002', name: 'Bruno', company: 'Padaria', notes: 'Entrega às 8h', stage: 'new' },
    ],
    deals: [],
    activities: [{ id: 'a1', contactId: 'cA', type: 'note', content: 'Pediu orçamento' }],
    pipeline: { stages: [{ id: 'new', name: 'Novo' }] },
    lastSync: '2026-11-02T09:00:00.000Z',
  },
  whl_labels_v2: {
    labels: [{ id: 'vip', name: 'VIP', color: '#f00' }],
    contactLabels: {},
    settings: { showInChatList: false, showColors: true, showIcons: false },
    lastUpdated: 1700000000000,
  },
};

// o que o /api/v1/crm/sync devolve: sem notes/company, e com um contato que
// foi apagado aqui (cZ) — a rota só insere/atualiza
const RESPOSTA = {
  success: true,
  data: {
    contacts: [
      { id: 'cA', phone: '5511911110001', name: 'Ana', stage: 'new', created_at: '2026-11-01', updated_at: '2026-11-01' },
      { id: 'cB', phone: '5511911110002', name: 'Bruno', stage: 'new', created_at: '2026-11-01', updated_at: '2026-11-01' },
      { id: 'cZ', phone: '5511911110009', name: 'Apagado', stage: 'new', created_at: '2026-11-01', updated_at: '2026-11-01' },
    ],
    deals: [],
    pipeline: null,
  },
};

test('E3-7: salvar na página do CRM não apaga as atividades nem as preferências das etiquetas', async () => {
  const { ctx, dados } = montar({ armazenado: ARMAZENADO, respostaDoServidor: RESPOSTA });
  await ctx.__saveData();
  await esperar();
  assert.deepStrictEqual(dados.whl_crm_v2.activities.map((a) => a.id), ['a1'], 'atividades apagadas');
  assert.deepStrictEqual(dados.whl_labels_v2.settings, ARMAZENADO.whl_labels_v2.settings, 'preferências das etiquetas apagadas');
});

test('E3-7: a gravação da página é reconhecida como nova pelo painel (carimbos renovados)', async () => {
  const { ctx, dados } = montar({ armazenado: ARMAZENADO, respostaDoServidor: RESPOSTA });
  await ctx.__saveData();
  // modules/crm.js ignora a escrita cujo lastSync é o dele; labels.js, a cujo
  // lastUpdated é o dele — a da página tem de chegar à tela do painel
  assert.notStrictEqual(dados.whl_crm_v2.lastSync, ARMAZENADO.whl_crm_v2.lastSync);
  assert.notStrictEqual(dados.whl_labels_v2.lastUpdated, ARMAZENADO.whl_labels_v2.lastUpdated);
});

test('E3-7: a cópia do servidor não apaga observações/empresa nem traz de volta o apagado', async () => {
  const { ctx, dados } = montar({ armazenado: ARMAZENADO, respostaDoServidor: RESPOSTA });
  await ctx.__saveData(); // 1ª gravação: a sincronização em segundo plano recebe a cópia do servidor
  await esperar();
  await ctx.__saveData(); // a próxima gravação persiste o estado
  await esperar();
  const porId = Object.fromEntries(dados.whl_crm_v2.contacts.map((c) => [c.id, c]));
  assert.deepStrictEqual(Object.keys(porId).sort(), ['cA', 'cB'], 'contato apagado voltou ou contato sumiu');
  assert.strictEqual(porId.cB.notes, 'Entrega às 8h');
  assert.strictEqual(porId.cB.company, 'Padaria');
});

test('E3-7: excluir na página apaga também a cópia do servidor', async () => {
  const m = comExclusao(montar({ armazenado: ARMAZENADO, respostaDoServidor: RESPOSTA }), ARMAZENADO.whl_crm_v2.contacts[1]);
  await m.ctx.__deleteContact();
  await esperar();
  assert.deepStrictEqual(m.dados.whl_crm_v2.contacts.map((c) => c.id), ['cA']);
  assert.ok(
    m.chamadas.some((c) => c.method === 'DELETE' && c.url === 'http://servidor.teste/api/v1/contacts/cB'),
    'não pediu ao servidor para apagar: ' + JSON.stringify(m.chamadas)
  );
});

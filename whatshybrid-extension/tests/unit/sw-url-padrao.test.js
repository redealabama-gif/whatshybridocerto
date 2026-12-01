/**
 * LGP-01b — a URL padrão que o service worker grava na instalação também não
 * pode ser localhost quando a extensão vem da Chrome Web Store.
 *
 * O LGP-01 corrigiu constants/endpoints.js (loja → servidor de produção), mas o
 * background.js (initDefaultConfig, roda na instalação e a cada início do
 * service worker) continuava gravando whl_backend_url = 'http://localhost:3000'
 * quando a chave não existia. crm.js, tasks.js, subscription-manager.js e a
 * tela de configurações leem essa chave direto; o BackendClient a adota no
 * boot e só volta para produção depois de o /health em localhost falhar (e não
 * volta se algo na máquina do cliente responder na porta 3000).
 *
 * Roda o endpoints.js e a função initDefaultConfig REAIS (lida do
 * background.js) num contexto de service worker.
 */
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { test } = require('../_harness');

const SW = fs.readFileSync(path.join(__dirname, '../../background.js'), 'utf8');
const ENDPOINTS = fs.readFileSync(path.join(__dirname, '../../constants/endpoints.js'), 'utf8');

async function defaultsDoServiceWorker({ daLoja, armazenado = {} }) {
  const inicio = SW.indexOf('async function initDefaultConfig()');
  const fim = SW.indexOf('chrome.runtime.onInstalled.addListener(async () => {');
  assert.ok(inicio > 0 && fim > inicio, 'initDefaultConfig não encontrada no background.js');
  const storage = { ...armazenado };
  const ctx = vm.createContext({
    console: { log() {}, warn() {}, error() {}, debug() {} },
    chrome: {
      runtime: {
        getManifest: () => (daLoja ? { update_url: 'https://clients2.google.com/service/update2/crx' } : {}),
      },
      storage: {
        local: {
          get: async (keys) => {
            const out = {};
            for (const k of [].concat(keys)) if (k in storage) out[k] = storage[k];
            return out;
          },
          set: async (obj) => {
            Object.assign(storage, obj);
          },
        },
      },
    },
  });
  vm.runInContext(ENDPOINTS, ctx); // o background.js faz importScripts dele
  vm.runInContext(`${SW.slice(inicio, fim)}\nthis.__init = initDefaultConfig;`, ctx);
  await ctx.__init();
  return { storage, padrao: ctx.WHL_ENDPOINTS.BACKEND_DEFAULT };
}

test('LGP-01b: instalada pela loja, o service worker NÃO grava localhost como servidor', async () => {
  const { storage, padrao } = await defaultsDoServiceWorker({ daLoja: true });
  assert.ok(!/localhost|127\.0\.0\.1/.test(storage.whl_backend_url), `gravou a máquina do cliente: ${storage.whl_backend_url}`);
  assert.strictEqual(storage.whl_backend_url, padrao);
});

test('LGP-01b: sem compactar (desenvolvimento), continua localhost:3000', async () => {
  const { storage } = await defaultsDoServiceWorker({ daLoja: false });
  assert.strictEqual(storage.whl_backend_url, 'http://localhost:3000');
});

test('LGP-01b: servidor já escolhido pelo usuário não é trocado', async () => {
  const { storage } = await defaultsDoServiceWorker({
    daLoja: true,
    armazenado: { whl_backend_url: 'https://api.minhaempresa.com.br' },
  });
  assert.strictEqual(storage.whl_backend_url, 'https://api.minhaempresa.com.br');
});

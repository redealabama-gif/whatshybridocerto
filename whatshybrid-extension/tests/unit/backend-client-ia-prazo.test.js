/**
 * Contrato de prazo e retry das chamadas de IA no BackendClient.
 *
 * O DEFEITO (relatado como "peço sugestão, dá erro; recarrego, espero, peço de
 * novo, funciona"):
 *   - o cliente abortava TODA requisição em 30 s, mas o servidor se dá até 35 s
 *     (routes/ai-v2.js) — resposta concluída e PAGA lá era descartada aqui;
 *   - o estouro caía no retry: cada tentativa refaz as DUAS chamadas ao
 *     provedor (classificador + geração), até 3 vezes = 6 chamadas cobradas
 *     por uma sugestão que o usuário vê como erro;
 *   - e cada estouro contava como "backend doente": 3 deles disparavam o
 *     failover, e só RECARREGANDO A PÁGINA a extensão voltava ao normal.
 *
 * Carrega o modules/backend-client.js REAL num contexto vm.
 */
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { test } = require('../_harness');

const SRC = fs.readFileSync(path.join(__dirname, '../../modules/backend-client.js'), 'utf8');

/**
 * @param {object} o
 * @param {'abort'|'ok'} o.resposta  como o fetch direto termina
 */
function carregar({ resposta = 'abort' } = {}) {
  const prazosDoProxy = [];   // timeout que o FETCH_PROXY recebeu
  const avisos = [];          // console.warn — delata handleBackendFailure
  let chamadasFetch = 0;

  const store = { whl_backend_client: JSON.stringify({ baseUrl: 'http://127.0.0.1:3000', accessToken: 'tok' }) };
  const quiet = { log() {}, info() {}, debug() {}, error() {}, warn: (...a) => avisos.push(a.join(' ')) };

  const sandbox = {
    console: quiet,
    document: { readyState: 'complete', addEventListener() {} },
    location: { origin: 'https://web.whatsapp.com' },
    addEventListener() {}, removeEventListener() {},
    setTimeout: (fn) => setImmediate(fn), clearTimeout() {},
    setInterval: () => 0, clearInterval() {},
    AbortController, URL, URLSearchParams,
    fetch: async () => {
      chamadasFetch++;
      if (resposta === 'ok') {
        return { ok: true, status: 200, json: async () => ({ success: true, response: 'oi' }) };
      }
      // é assim que o navegador sinaliza prazo estourado
      throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
    },
    chrome: {
      runtime: {
        id: 'x',
        lastError: null,
        onMessage: { addListener() {} },
        // Registra o prazo pedido e devolve falha, para o código seguir pelo
        // fetch direto — que é onde contamos as tentativas.
        sendMessage(msg, cb) {
          if (msg && msg.type === 'FETCH_PROXY') prazosDoProxy.push(msg.timeout);
          if (typeof cb === 'function') cb({ success: false, error: 'proxy desligado no teste' });
        },
      },
      storage: {
        local: {
          get: async (keys) => {
            const list = Array.isArray(keys) ? keys : [keys];
            const out = {};
            for (const k of list) if (k in store) out[k] = store[k];
            return out;
          },
          set: async (o) => { Object.assign(store, o); },
          remove: async () => {},
        },
        onChanged: { addListener() {} },
      },
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox);
  return {
    cliente: sandbox.window.BackendClient,
    prazosDoProxy,
    avisos,
    fetches: () => chamadasFetch,
  };
}

test('IA pede prazo maior que o teto do servidor (35 s), não os 30 s genéricos', async () => {
  const { cliente, prazosDoProxy } = carregar();
  await cliente.ai.process('5511999990000@c.us', 'oi').catch(() => {});
  assert.ok(prazosDoProxy.length > 0, 'nenhuma requisição saiu');
  const prazo = prazosDoProxy[0];
  assert.ok(
    prazo > 35000,
    `a chamada de IA saiu com prazo de ${prazo} ms; precisa ser maior que o teto de 35 s do servidor, ` +
    'senão resposta concluída e paga no backend é descartada no cliente'
  );
});

test('prazo estourado numa chamada de IA NÃO é repetido (não cobra os tokens de novo)', async () => {
  const { cliente, fetches } = carregar();
  await cliente.ai.process('5511999990000@c.us', 'oi').catch(() => {});
  assert.strictEqual(
    fetches(), 1,
    `a chamada de IA foi feita ${fetches()}x depois do estouro; cada tentativa refaz o classificador ` +
    'e a geração no backend e cobra os tokens de novo'
  );
});

test('prazo estourado numa chamada de IA não marca o backend como doente', async () => {
  const { cliente, avisos } = carregar();
  await cliente.ai.process('5511999990000@c.us', 'oi').catch(() => {});
  const marcou = avisos.some((a) => /Backend failure/i.test(a));
  assert.ok(
    !marcou,
    'o estouro contou como falha de saúde do backend — é isso que leva ao failover e obriga a ' +
    'recarregar a página para a extensão voltar a funcionar'
  );
});

test('o resto das rotas continua com 30 s e com retry (não foi afetado)', async () => {
  const { cliente, prazosDoProxy, fetches } = carregar();
  // rota comum: contatos. Qualquer POST/GET que não seja de IA serve.
  await cliente.contacts?.list?.().catch(() => {});
  if (!prazosDoProxy.length) return; // essa rota não existe nesta versão: nada a afirmar
  assert.strictEqual(prazosDoProxy[0], 30000, 'rota comum deveria continuar com 30 s');
  assert.ok(fetches() > 1, 'rota comum deveria continuar repetindo em erro de rede');
});

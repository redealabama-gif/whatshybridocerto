/**
 * E1-5 — quem paga o ANUAL continua assinante depois do dia 30.
 *
 * activateWorkspaceSubscription gravava o próximo vencimento como "agora + 30
 * dias" para qualquer ciclo. No anual (um pagamento só, 12 meses) isso fazia:
 *   - fatura com período de 30 dias;
 *   - código de ativação da extensão vencendo em 30 dias;
 *   - no dia 30, o cron de cobrança (processExpiredSubscriptions) marcar o
 *     cliente como inadimplente e gerar link de "renovação" — depois vêm os
 *     avisos de cobrança (dias 1/3/7) e a suspensão.
 *
 * Router e banco SQLite REAIS (migrations); do MercadoPagoService só a rede é
 * dublê. Para "andar no tempo" só o relógio (Date) é falso: timers, promises e
 * sockets continuam reais.
 */
const request = require('supertest');

jest.mock('../../src/services/MercadoPagoService', () => {
  const real = jest.requireActual('../../src/services/MercadoPagoService');
  real.validateWebhookSignature = jest.fn(() => true);
  real.getPayment = jest.fn();
  real.getPreapproval = jest.fn();
  real.getAuthorizedPayment = jest.fn();
  return real;
});

const { ensureDb, buildApp, database, cleanupDb } = require('./helpers/app');
const mp = require('../../src/services/MercadoPagoService');

const DIA = 86400000;
const SO_O_RELOGIO = [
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
  'setInterval',
  'clearInterval',
  'setTimeout',
  'clearTimeout',
];

let app;
let n = 0;

function seed(plan) {
  n += 1;
  const ws = `ws-anual-${n}`;
  const owner = `user-anual-${n}`;
  database.run('INSERT INTO users (id, email, password) VALUES (?, ?, ?)', [
    owner,
    `${owner}@example.com`,
    'x',
  ]);
  database.run(
    'INSERT INTO workspaces (id, name, owner_id, plan, subscription_status) VALUES (?, ?, ?, ?, ?)',
    [ws, 'WS anual', owner, plan, 'trialing']
  );
  return ws;
}

async function pagar(ws, plan, ciclo) {
  const pid = `pay-${ws}`;
  mp.getPayment.mockResolvedValue({
    status: 'approved',
    external_reference: `${ws}|${plan}${ciclo === 'annual' ? '|cycle:annual' : ''}`,
    transaction_amount: mp.precoDoPlano(plan, ciclo),
    currency_id: 'BRL',
  });
  const res = await request(app)
    .post('/api/v1/webhooks/payment/mercadopago-saas')
    .send({ type: 'payment', data: { id: pid } });
  expect(res.status).toBe(200);
  const t0 = Date.now();
  for (;;) {
    const row = database.get('SELECT status FROM webhook_inbox WHERE provider_event_id = ?', [pid]);
    if (row && ['processed', 'failed', 'ignored'].includes(row.status)) break;
    if (Date.now() - t0 > 5000) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  return pid;
}

const diasAte = (iso) => (new Date(iso).getTime() - Date.now()) / DIA;

async function noDia(dia, fn) {
  jest.useFakeTimers({ now: Date.now() + dia * DIA, doNotFake: SO_O_RELOGIO });
  try {
    return await fn();
  } finally {
    jest.useRealTimers();
  }
}

beforeAll(async () => {
  await ensureDb();
  app = buildApp({
    '/api/v1/webhooks/payment': require('../../src/routes/webhooks-payment-saas'),
    '/api/v1/subscription': require('../../src/routes/subscription'),
  });
});
afterAll(() => cleanupDb());
beforeEach(() => mp.getPayment.mockReset());

describe('anual pago → vencimento, fatura e código da extensão em 12 meses', () => {
  for (const plan of ['starter', 'pro', 'business']) {
    test(`${plan} anual`, async () => {
      const ws = seed(plan);
      const pid = await pagar(ws, plan, 'annual');
      const w = database.get(
        'SELECT subscription_status, next_billing_at FROM workspaces WHERE id = ?',
        [ws]
      );
      const fatura = database.get(
        'SELECT period_end FROM billing_invoices WHERE provider_ref = ?',
        [pid]
      );
      const codigo = database.get(
        'SELECT expires_at FROM subscription_codes WHERE workspace_id = ?',
        [ws]
      );
      expect(w.subscription_status).toBe('active');
      expect(diasAte(w.next_billing_at)).toBeGreaterThan(360);
      expect(diasAte(fatura.period_end)).toBeGreaterThan(360);
      expect(diasAte(codigo.expires_at)).toBeGreaterThan(360);
    });
  }
});

describe('dia 31 de quem pagou o anual', () => {
  test('o cron de cobrança não o marca como inadimplente', async () => {
    const ws = seed('pro');
    await pagar(ws, 'pro', 'annual');
    const cron = require('../../src/jobs/billingCron');
    await noDia(31, () => cron.processExpiredSubscriptions());
    const w = database.get(
      'SELECT subscription_status, past_due_since FROM workspaces WHERE id = ?',
      [ws]
    );
    expect(w.subscription_status).toBe('active');
    expect(w.past_due_since).toBeNull();
  });

  test('o código da extensão continua válido', async () => {
    const ws = seed('starter');
    await pagar(ws, 'starter', 'annual');
    const { code } = database.get('SELECT code FROM subscription_codes WHERE workspace_id = ?', [
      ws,
    ]);
    const res = await noDia(31, () =>
      request(app).post('/api/v1/subscription/validate').send({ code })
    );
    expect(res.status).toBe(200);
    expect(res.body.valid).toBe(true);
  });
});

describe('mensal continua mensal (não pode mudar)', () => {
  test('vencimento em 30 dias e, no dia 31 sem pagamento novo, vira inadimplente', async () => {
    const ws = seed('starter');
    const pid = await pagar(ws, 'starter', 'monthly');
    const w = database.get('SELECT next_billing_at FROM workspaces WHERE id = ?', [ws]);
    const fatura = database.get('SELECT period_end FROM billing_invoices WHERE provider_ref = ?', [
      pid,
    ]);
    expect(Math.round(diasAte(w.next_billing_at))).toBe(30);
    expect(Math.round(diasAte(fatura.period_end))).toBe(30);

    const cron = require('../../src/jobs/billingCron');
    await noDia(31, () => cron.processExpiredSubscriptions());
    const depois = database.get('SELECT subscription_status FROM workspaces WHERE id = ?', [ws]);
    expect(depois.subscription_status).toBe('past_due');
  });
});

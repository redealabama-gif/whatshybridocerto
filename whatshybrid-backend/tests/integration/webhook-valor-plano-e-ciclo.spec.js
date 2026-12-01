/**
 * E1-4 — o webhook ativa todo plano/ciclo que vendemos e barra valor irrisório.
 *
 * A guarda anti-underpayment (validatePaymentAmount) tinha faixas fixas só de
 * Starter (R$ 12–60) e Pro (R$ 24–110), anteriores ao Business e ao anual:
 *   - Starter/Pro ANUAL pago certo (R$ 499 / R$ 999) ficava fora da faixa e
 *     era RECUSADO — o cliente pagava e o plano não ativava;
 *   - Business não estava na tabela → "plano não mapeado" → qualquer valor
 *     passava, inclusive R$ 0,01;
 *   - e o chamador ignorava a recusa: seguia gravando o ciclo anual e
 *     concedendo a cota do plano (resetMonthlyForPlan) sem ativar nada.
 *
 * Router REAL, banco SQLite REAL com as migrations; do MercadoPagoService só
 * as chamadas de rede são dublês — preços e precoDoPlano são os de verdade.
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
const { PLAN_TOKENS } = require('../../src/services/TokenService');

let app;
let n = 0;

function seed(plan) {
  n += 1;
  const ws = `ws-valor-${n}`;
  const owner = `user-valor-${n}`;
  database.run('INSERT INTO users (id, email, password) VALUES (?, ?, ?)', [
    owner,
    `${owner}@example.com`,
    'x',
  ]);
  // estado real depois do cadastro: plano escolhido, em teste grátis
  database.run(
    'INSERT INTO workspaces (id, name, owner_id, plan, subscription_status) VALUES (?, ?, ?, ?, ?)',
    [ws, 'WS valor', owner, plan, 'trialing']
  );
  return ws;
}

async function pagar(ws, plan, ciclo, valor) {
  const pid = `pay-${ws}`;
  mp.getPayment.mockResolvedValue({
    status: 'approved',
    external_reference: `${ws}|${plan}${ciclo === 'annual' ? '|cycle:annual' : ''}`,
    transaction_amount: valor,
    currency_id: 'BRL',
  });
  const res = await request(app)
    .post('/api/v1/webhooks/payment/mercadopago-saas')
    .send({ type: 'payment', data: { id: pid } });
  expect(res.status).toBe(200);
  // espera o processamento assíncrono TERMINAR (processed ou failed)
  const t0 = Date.now();
  for (;;) {
    const row = database.get('SELECT status FROM webhook_inbox WHERE provider_event_id = ?', [pid]);
    if (row && ['processed', 'failed', 'ignored'].includes(row.status)) break;
    if (Date.now() - t0 > 5000) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  return pid;
}

const estado = (ws, pid) => ({
  ws: database.get(
    'SELECT plan, subscription_status, billing_cycle, annual_period_end FROM workspaces WHERE id = ?',
    [ws]
  ),
  invoice: database.get('SELECT status, amount FROM billing_invoices WHERE provider_ref = ?', [
    pid,
  ]),
  cota: database.get('SELECT tokens_total FROM workspace_credits WHERE workspace_id = ?', [ws]),
});

beforeAll(async () => {
  await ensureDb();
  app = buildApp({ '/api/v1/webhooks/payment': require('../../src/routes/webhooks-payment-saas') });
});
afterAll(() => cleanupDb());
beforeEach(() => mp.getPayment.mockReset());

const PLANOS = ['starter', 'pro', 'business'];
const CICLOS = ['monthly', 'annual'];

describe('preço cheio → ativa (todo plano × todo ciclo que vendemos)', () => {
  for (const plan of PLANOS) {
    for (const ciclo of CICLOS) {
      test(`${plan} ${ciclo} (R$ ${mp.precoDoPlano(plan, ciclo)})`, async () => {
        const ws = seed(plan);
        const valor = mp.precoDoPlano(plan, ciclo);
        const pid = await pagar(ws, plan, ciclo, valor);
        const e = estado(ws, pid);
        expect(e.invoice && e.invoice.status).toBe('paid');
        expect(e.invoice.amount).toBe(valor);
        expect(e.ws.plan).toBe(plan);
        expect(e.ws.subscription_status).toBe('active');
        expect(e.cota && e.cota.tokens_total).toBe(PLAN_TOKENS[plan]);
        if (ciclo === 'annual') {
          expect(e.ws.billing_cycle).toBe('annual');
          expect(e.ws.annual_period_end).toBeTruthy();
        }
      });
    }
  }
});

describe('com cupom de 50% no 1º pagamento → ativa', () => {
  for (const plan of PLANOS) {
    for (const ciclo of CICLOS) {
      test(`${plan} ${ciclo} pela metade`, async () => {
        const ws = seed(plan);
        const valor = Number((mp.precoDoPlano(plan, ciclo) / 2).toFixed(2));
        const pid = await pagar(ws, plan, ciclo, valor);
        const e = estado(ws, pid);
        expect(e.invoice && e.invoice.status).toBe('paid');
        expect(e.ws.subscription_status).toBe('active');
      });
    }
  }
});

describe('valor irrisório (R$ 0,01) → NÃO ativa, NÃO dá cota, NÃO grava ciclo', () => {
  for (const plan of PLANOS) {
    for (const ciclo of CICLOS) {
      test(`${plan} ${ciclo}`, async () => {
        const ws = seed(plan);
        const pid = await pagar(ws, plan, ciclo, 0.01);
        const e = estado(ws, pid);
        expect(e.invoice).toBeFalsy();
        expect(e.ws.subscription_status).toBe('trialing');
        expect(e.ws.billing_cycle === 'annual').toBe(false);
        expect(e.cota && e.cota.tokens_total).not.toBe(PLAN_TOKENS[plan]);
      });
    }
  }
});

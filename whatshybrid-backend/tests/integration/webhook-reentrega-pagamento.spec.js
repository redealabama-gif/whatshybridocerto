/**
 * E1-6 — o Mercado Pago avisar DE NOVO o mesmo pagamento não pode dar outra cota.
 *
 * O MP reenvia avisos (novas tentativas e, para o mesmo pagamento, os eventos
 * payment.created e payment.updated). A fatura já era idempotente
 * (activateWorkspaceSubscription devolve { duplicate: true }), mas o chamador
 * seguia como se fosse um pagamento novo:
 *   - resetMonthlyForPlan(workspaceId, plan) SEM chave de idempotência →
 *     o consumo do mês voltava a zero (cota cheia de novo, sem pagar);
 *   - no anual, annual_period_end = "agora + 12 meses" → cada reaviso
 *     empurrava o fim do período para a frente.
 *
 * Banco SQLite REAL (migrations) e handler REAL do webhook; do
 * MercadoPagoService só a rede é dublê. O handler é chamado direto e aguardado
 * até o fim: no reaviso a inbox não ganha linha nova (UNIQUE), então não há
 * linha para esperar — com o await o teste não depende de tempo.
 */
jest.mock('../../src/services/MercadoPagoService', () => {
  const real = jest.requireActual('../../src/services/MercadoPagoService');
  real.validateWebhookSignature = jest.fn(() => true);
  real.getPayment = jest.fn();
  real.getPreapproval = jest.fn();
  real.getAuthorizedPayment = jest.fn();
  return real;
});

const { ensureDb, database, cleanupDb } = require('./helpers/app');
const mp = require('../../src/services/MercadoPagoService');
const tokens = require('../../src/services/TokenService');
const { handleMercadoPagoWebhook } = require('../../src/routes/webhooks-payment-saas');

const TPR = tokens.TOKENS_POR_RESPOSTA;
let n = 0;

function seed(plan) {
  n += 1;
  const ws = `ws-reaviso-${n}`;
  const owner = `user-reaviso-${n}`;
  database.run('INSERT INTO users (id, email, password) VALUES (?, ?, ?)', [
    owner,
    `${owner}@example.com`,
    'x',
  ]);
  database.run(
    'INSERT INTO workspaces (id, name, owner_id, plan, subscription_status) VALUES (?, ?, ?, ?, ?)',
    [ws, 'WS reaviso', owner, plan, 'trialing']
  );
  return ws;
}

/** Um aviso do MP sobre o pagamento `pid` (aprovado), processado até o fim. */
async function aviso(pid, ws, plan, ciclo, action = 'payment.created') {
  mp.getPayment.mockResolvedValue({
    status: 'approved',
    external_reference: `${ws}|${plan}${ciclo === 'annual' ? '|cycle:annual' : ''}`,
    transaction_amount: mp.precoDoPlano(plan, ciclo),
    currency_id: 'BRL',
  });
  const req = { headers: {}, query: {}, body: { action, type: 'payment', data: { id: pid } } };
  const res = { status: () => res, json: () => res };
  await handleMercadoPagoWebhook(req, res);
}

const usado = (ws) =>
  database.get('SELECT tokens_used FROM workspace_credits WHERE workspace_id = ?', [ws])
    .tokens_used;
const renovacoes = (ws) =>
  database.get(
    "SELECT COUNT(*) AS n FROM token_transactions WHERE workspace_id = ? AND type = 'plan_renewal'",
    [ws]
  ).n;
const fimDoAnual = (ws) =>
  database.get('SELECT annual_period_end FROM workspaces WHERE id = ?', [ws]).annual_period_end;

beforeAll(async () => {
  await ensureDb();
});
afterAll(() => cleanupDb());
beforeEach(() => mp.getPayment.mockReset());

describe('reaviso do MESMO pagamento', () => {
  test('mensal: o consumo do mês continua o mesmo (não vira cota cheia)', async () => {
    const ws = seed('pro');
    await aviso('pay-r1', ws, 'pro', 'monthly');
    expect(renovacoes(ws)).toBe(1);

    tokens.consume(ws, 500 * TPR); // cliente usou 500 respostas
    expect(usado(ws)).toBe(500 * TPR);

    await aviso('pay-r1', ws, 'pro', 'monthly', 'payment.updated');
    expect(usado(ws)).toBe(500 * TPR);
    expect(renovacoes(ws)).toBe(1);
  });

  test('anual: o fim do período não anda e o consumo continua o mesmo', async () => {
    const ws = seed('starter');
    await aviso('pay-r2', ws, 'starter', 'annual');
    const fim = fimDoAnual(ws);
    expect(fim).toBeTruthy();
    tokens.consume(ws, 100 * TPR);

    await new Promise((r) => setTimeout(r, 20)); // o relógio anda entre os avisos
    await aviso('pay-r2', ws, 'starter', 'annual', 'payment.updated');
    expect(fimDoAnual(ws)).toBe(fim);
    expect(usado(ws)).toBe(100 * TPR);
    expect(renovacoes(ws)).toBe(1);
  });
});

describe('pagamento NOVO continua renovando (não pode mudar)', () => {
  test('mensal: a cobrança do mês seguinte zera o consumo e dá a cota de novo', async () => {
    const ws = seed('starter');
    await aviso('pay-r3a', ws, 'starter', 'monthly');
    tokens.consume(ws, 300 * TPR);
    expect(usado(ws)).toBe(300 * TPR);

    await aviso('pay-r3b', ws, 'starter', 'monthly');
    expect(usado(ws)).toBe(0);
    expect(renovacoes(ws)).toBe(2);
  });

  test('anual: o fim do período é o vencimento gravado pela fatura deste pagamento', async () => {
    const ws = seed('business');
    await aviso('pay-r4', ws, 'business', 'annual');
    const fatura = database.get('SELECT period_end FROM billing_invoices WHERE provider_ref = ?', [
      'pay-r4',
    ]);
    const w = database.get('SELECT next_billing_at, billing_cycle FROM workspaces WHERE id = ?', [
      ws,
    ]);
    expect(w.billing_cycle).toBe('annual');
    expect(fimDoAnual(ws)).toBe(fatura.period_end);
    expect(w.next_billing_at).toBe(fatura.period_end);
  });
});

/**
 * E1-7 — anual com viagem no tempo: 13 meses pelo webhook e pelo cron REAIS.
 *
 * A regra é a do próprio cron (billingCron.renovarCotaAnual): "a cota continua
 * MENSAL". 12 meses pagos = 12 cotas, uma por mês DA ASSINATURA, nenhuma
 * depois do fim.
 *
 * Medido antes da correção (a cota renovava pelo mês do CALENDÁRIO, com uma
 * chave diferente da usada no pagamento), para quem paga no dia 15:
 *   - cota no pagamento e OUTRA na madrugada seguinte — o que o cliente usou
 *     no dia do pagamento volta a zero;
 *   - renovação todo dia 1º, e mais uma cota cheia no mês em que o período
 *     termina (para os dias 1–15);
 *   = 14 cotas para 12 meses pagos.
 *
 * Só o relógio do JavaScript é falso (Date): timers, promises e sockets são
 * reais. O SQLite usa o relógio REAL em CURRENT_TIMESTAMP, por isso o teste
 * não confere datas gravadas pelo banco (p.ex. past_due_since) e não roda a
 * suspensão no fim — a escada de cobrança tem teste próprio
 * (billing-dunning-suspend.test.js).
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
const tokens = require('../../src/services/TokenService');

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
const TPR = tokens.TOKENS_POR_RESPOSTA;
const WS = 'ws-anual-13m';
const PAGAMENTO = '2027-01-15T15:00:00.000Z'; // 15/01/2027, 12:00 em Brasília

let app;
let cron;
let codigo;

const usado = () =>
  database.get('SELECT tokens_used FROM workspace_credits WHERE workspace_id = ?', [WS])
    .tokens_used / TPR;
const cotas = () =>
  database.get(
    "SELECT COUNT(*) AS n FROM token_transactions WHERE workspace_id = ? AND type = 'plan_renewal'",
    [WS]
  ).n;
const status = () =>
  database.get('SELECT subscription_status FROM workspaces WHERE id = ?', [WS]).subscription_status;
const validar = () => request(app).post('/api/v1/subscription/validate').send({ code: codigo });

/** O ciclo diário do cron, rodado DUAS vezes no mesmo dia (tem de ser idempotente). */
async function cronNoDia(iso) {
  jest.setSystemTime(new Date(iso));
  // o ciclo diário inteiro loga muito (campanhas de e-mail etc.); só o efeito importa aqui
  const calar = ['log', 'warn', 'error'].map((m) =>
    jest.spyOn(console, m).mockImplementation(() => {})
  );
  try {
    await cron.runAll();
    await cron.runAll();
  } finally {
    calar.forEach((s) => s.mockRestore());
  }
}

beforeAll(async () => {
  await ensureDb();
  app = buildApp({
    '/api/v1/webhooks/payment': require('../../src/routes/webhooks-payment-saas'),
    '/api/v1/subscription': require('../../src/routes/subscription'),
  });
  cron = require('../../src/jobs/billingCron');
  jest.useFakeTimers({ now: new Date(PAGAMENTO), doNotFake: SO_O_RELOGIO });

  database.run('INSERT INTO users (id, email, password) VALUES (?, ?, ?)', [
    'user-anual-13m',
    'user-anual-13m@example.com',
    'x',
  ]);
  database.run(
    'INSERT INTO workspaces (id, name, owner_id, plan, subscription_status) VALUES (?, ?, ?, ?, ?)',
    [WS, 'WS anual 13 meses', 'user-anual-13m', 'starter', 'trialing']
  );
  mp.getPayment.mockResolvedValue({
    status: 'approved',
    external_reference: `${WS}|starter|cycle:annual`,
    transaction_amount: mp.precoDoPlano('starter', 'annual'),
    currency_id: 'BRL',
  });
  await request(app)
    .post('/api/v1/webhooks/payment/mercadopago-saas')
    .send({ type: 'payment', data: { id: 'pay-anual-13m' } });
  for (let i = 0; i < 250; i++) {
    const row = database.get('SELECT status FROM webhook_inbox WHERE provider_event_id = ?', [
      'pay-anual-13m',
    ]);
    if (row && row.status === 'processed') break;
    await new Promise((r) => setTimeout(r, 20));
  }
  codigo = database.get('SELECT code FROM subscription_codes WHERE workspace_id = ?', [WS]).code;
});

afterAll(() => {
  jest.useRealTimers();
  cleanupDb();
});

test('o pagamento ativa o anual e dá a 1ª cota', () => {
  expect(status()).toBe('active');
  expect(cotas()).toBe(1);
  expect(usado()).toBe(0);
});

test('o cron da madrugada seguinte NÃO dá outra cota no mês do pagamento', async () => {
  tokens.consume(WS, 400 * TPR); // usou 400 das 500 no dia do pagamento
  await cronNoDia('2027-01-16T06:00:00.000Z');
  expect(usado()).toBe(400);
  expect(cotas()).toBe(1);
});

describe('meses 2 a 12 da assinatura', () => {
  for (let m = 1; m <= 11; m++) {
    const primeiro = new Date(Date.UTC(2027, m, 1, 6, 0, 0)).toISOString();
    // 06:00 UTC = 03:00 em Brasília, a hora em que o cron roda de verdade
    const aniversario = new Date(Date.UTC(2027, m, 15, 6, 0, 0)).toISOString();

    test(`${primeiro.slice(0, 7)}: dia 1º não renova; a madrugada do dia 15 renova uma vez`, async () => {
      await cronNoDia(primeiro);
      expect(cotas()).toBe(m);
      tokens.consume(WS, 50 * TPR);

      await cronNoDia(aniversario);
      expect(cotas()).toBe(m + 1);
      expect(usado()).toBe(0);
      expect(status()).toBe('active');
      const v = await validar();
      expect(v.status).toBe(200);
      expect(v.body.valid).toBe(true);

      tokens.consume(WS, 100 * TPR);
    });
  }
});

describe('depois dos 12 meses', () => {
  test('o dia 1º do mês em que o período termina não dá cota', async () => {
    await cronNoDia('2028-01-01T06:00:00.000Z');
    expect(cotas()).toBe(12);
    expect(usado()).toBe(100);
  });

  test('na madrugada do último dia (o período acaba às 15:00 UTC) não dá a 13ª cota', async () => {
    await cronNoDia('2028-01-15T06:00:00.000Z');
    expect(cotas()).toBe(12);
    expect(usado()).toBe(100);
    expect(status()).toBe('active');
  });

  test('período encerrado: nenhuma cota a mais, renovação cobrada, código expirado', async () => {
    jest.setSystemTime(new Date('2028-01-15T18:00:00.000Z'));
    cron.renovarCotaAnual();
    await cron.processExpiredSubscriptions();
    expect(cotas()).toBe(12);
    expect(status()).toBe('past_due');
    const v = await validar();
    expect(v.status).toBe(403);
    expect(v.body.code).toBe('CODE_EXPIRED');
  });
});

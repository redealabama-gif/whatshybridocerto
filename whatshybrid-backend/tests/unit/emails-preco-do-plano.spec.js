/**
 * E1-2 — os e-mails de cobrança dizem o preço que o link cobra.
 *
 * Defeito: utils/emailListeners.js tinha uma tabela de preço PRÓPRIA nos
 * listeners de fim de trial e de 1ª cobrança — { starter: 49.90, pro: 99.90 }
 * com fallback 99.90 —, criada antes do plano Business. O cliente Business
 * lia "plano BUSINESS (R$ 99,90/mês)" no e-mail e, no link, o MercadoPago
 * cobrava R$ 299,90 (createPreference usa MercadoPagoService.PLAN_PRICES).
 *
 * Aqui o evento sai pelo EventBus real, o listener real monta o e-mail real;
 * só o banco é dublê (devolve o dono do workspace) e o envio é capturado.
 */
jest.mock('../../src/utils/database', () => ({
  get: jest.fn(),
  run: jest.fn(),
  all: jest.fn(() => []),
}));

const db = require('../../src/utils/database');
const events = require('../../src/utils/events');
const emailService = require('../../src/services/EmailService');
const mp = require('../../src/services/MercadoPagoService');
const listeners = require('../../src/utils/emailListeners');

const brl = (n) => {
  const [int, dec] = Number(n).toFixed(2).split('.');
  return `${int.replace(/\B(?=(\d{3})+(?!\d))/g, '.')},${dec}`;
};
const esperar = () => new Promise((r) => setTimeout(r, 20));

let enviados = [];
beforeAll(() => {
  jest.spyOn(emailService, 'send').mockImplementation(async (msg) => {
    enviados.push(msg);
    return { ok: true };
  });
  listeners.setup();
});
beforeEach(() => {
  enviados = [];
});

const dono = (plan) => ({
  email: `dono-${plan}@example.com`,
  name: 'Dono',
  plan,
  workspace_id: `ws-${plan}`,
});

describe.each(['starter', 'pro', 'business'])('plano %s', (plan) => {
  const preco = `R$ ${brl(mp.PLAN_PRICES[plan])}/mês`;

  test('e-mail de fim de trial cita o preço do plano', async () => {
    db.get.mockReturnValue(dono(plan));
    events.emit('subscription.trial_ending', { workspace_id: `ws-${plan}`, days_left: 3 });
    await esperar();
    expect(enviados).toHaveLength(1);
    expect(enviados[0].html).toContain(preco);
  });

  test('e-mail da 1ª cobrança cita o preço que o link cobra', async () => {
    db.get.mockReturnValue(dono(plan));
    events.emit('subscription.first_invoice_pending', {
      workspace_id: `ws-${plan}`,
      plan,
      payment_url: 'https://pagamento.example/x',
    });
    await esperar();
    expect(enviados).toHaveLength(1);
    expect(enviados[0].html).toContain(preco);
  });
});

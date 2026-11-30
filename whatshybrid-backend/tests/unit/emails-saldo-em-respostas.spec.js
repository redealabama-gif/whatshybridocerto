/**
 * E1-3 — os e-mails de saldo falam na unidade que o cliente comprou.
 *
 * Desde o P4 o cliente compra RESPOSTAS (planos, pacotes, painel, site);
 * token é a unidade interna de débito. Três e-mails ficaram para trás:
 *   - pacote comprado: "🪙 3.840.000 tokens adicionados" para quem comprou
 *     o pacote de 2.000 respostas;
 *   - saldo baixo: "Saldo atual: 96.000 de 960.000 tokens";
 *   - saldo esgotado: "pacotes avulsos a partir de R$ 19,00" — preço que não
 *     existe (o menor pacote é 200 respostas por R$ 24,00).
 *
 * Evento real no EventBus, listener e template reais; só o banco é dublê.
 * O texto conferido é o VISÍVEL (sem tags): a URL do botão aponta para a aba
 * "#tokens" do painel, que é só um id de âncora.
 */
jest.mock('../../src/utils/database', () => ({
  get: jest.fn(() => ({
    email: 'dono@example.com',
    name: 'Dono',
    plan: 'pro',
    workspace_id: 'ws-1',
  })),
  run: jest.fn(),
  all: jest.fn(() => []),
}));

const events = require('../../src/utils/events');
const emailService = require('../../src/services/EmailService');
const ts = require('../../src/services/TokenService');
const listeners = require('../../src/utils/emailListeners');

const TPR = ts.TOKENS_POR_RESPOSTA;
const visivel = (m) => `${m.subject} ${m.html.replace(/<[^>]+>/g, ' ')}`.replace(/\s+/g, ' ');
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

describe('pacote avulso comprado', () => {
  test('pack_2000 → "2.000 respostas", nada de tokens', async () => {
    const pkg = ts.TOKEN_PACKAGES.pack_2000;
    events.emit('tokens.topup_confirmed', {
      workspace_id: 'ws-1',
      tokens_added: pkg.tokens,
      respostas_added: pkg.respostas,
      payment_id: 'p1',
    });
    await esperar();
    expect(enviados).toHaveLength(1);
    const t = visivel(enviados[0]);
    expect(t).toContain('2.000 respostas');
    expect(t).not.toMatch(/token/i);
  });

  test('evento antigo (só tokens_added) também sai em respostas', async () => {
    events.emit('tokens.topup_confirmed', {
      workspace_id: 'ws-1',
      tokens_added: 600 * TPR,
      payment_id: 'p2',
    });
    await esperar();
    const t = visivel(enviados[0]);
    expect(t).toContain('600 respostas');
    expect(t).not.toMatch(/token/i);
  });
});

describe('saldo baixo', () => {
  test('saldo e total em respostas', async () => {
    events.emit('tokens.low_balance', {
      workspace_id: 'ws-1',
      balance: 50 * TPR,
      total: 500 * TPR,
      pct: 10,
    });
    await esperar();
    expect(enviados).toHaveLength(1);
    const t = visivel(enviados[0]);
    expect(t).toContain('50 de 500 respostas');
    expect(t).toContain('90%');
    expect(t).not.toMatch(/token/i);
  });
});

describe('saldo esgotado', () => {
  test('cita o menor pacote que existe, em respostas e com o preço real', async () => {
    const menor = ts
      .listarPacotes()
      .map((p) => ({
        respostas: p.respostas,
        reais: ts.TOKEN_PACKAGES[p.id].price_brl_cents / 100,
      }))
      .sort((a, b) => a.reais - b.reais)[0];
    const reais = menor.reais.toFixed(2).replace('.', ',');
    events.emit('tokens.exhausted', { workspace_id: 'ws-1' });
    await esperar();
    expect(enviados).toHaveLength(1);
    const t = visivel(enviados[0]);
    expect(t).toContain(`a partir de ${menor.respostas} respostas por R$ ${reais}`);
    expect(t).not.toContain('R$ 19,00');
    expect(t).not.toMatch(/token/i);
  });
});

/**
 * E1-8 — Limites por plano: o número que a home promete é o que o backend
 * barra e o que a extensão aplica.
 *
 * O E1-1 trava preço, cota de respostas e pacotes. Este trava os LIMITES que
 * os cards da home vendem com número — contatos, tarefas e disparo em massa
 * por dia — contra as duas fontes que os aplicam:
 *   - backend: PLAN_LIMITS de middleware/subscription.js (checkLimit nas rotas);
 *   - extensão: PLANS de modules/subscription-manager.js (carregado de verdade,
 *     num contexto isolado com window/chrome de mentira).
 * A verdade é o backend; home e extensão são conferidas contra ele.
 *
 * Fora daqui, de propósito (decisão do dono, registrada no relatório da E1):
 * "Acesso à API e webhooks" e "Equipe maior — até 25 pessoas" do Business
 * não têm número aplicado em lugar nenhum.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const { PLAN_LIMITS } = require('../../src/middleware/subscription');

const BACKEND = path.resolve(__dirname, '../..');
const EXT = path.resolve(BACKEND, '../whatshybrid-extension');
const milhar = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
const texto = (html) =>
  html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ');

// Cards da home, na ordem em que aparecem: Free, Starter, Pro, Business.
const CARDS = (() => {
  const html = fs.readFileSync(path.join(BACKEND, 'public', 'index.html'), 'utf8');
  const partes = html.split(/<div class="plan[^"]*plan-card-3d">/).slice(1, 5);
  const [free, starter, pro, business] = partes.map((p) => texto(p.split(/<\/section>/)[0]));
  return { free, starter, pro, business };
})();

// PLANS da extensão, carregado do arquivo real.
const PLANS_EXT = (() => {
  const nada = () => {};
  const window = { addEventListener: nada, removeEventListener: nada };
  const contexto = {
    window,
    console: { log: nada, info: nada, warn: nada, error: nada, debug: nada },
    document: {
      readyState: 'complete',
      addEventListener: nada,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => ({ style: {}, classList: { add: nada, remove: nada } }),
    },
    chrome: {
      storage: { local: { get: async () => ({}), set: async () => {} } },
      runtime: { sendMessage: () => Promise.resolve(), getManifest: () => ({ version: '0.0.0' }) },
    },
    localStorage: { getItem: () => null, setItem: nada, removeItem: nada },
    setTimeout: nada,
    clearTimeout: nada,
    setInterval: nada,
    clearInterval: nada,
  };
  const src = fs.readFileSync(path.join(EXT, 'modules', 'subscription-manager.js'), 'utf8');
  vm.runInNewContext(src, contexto, { filename: 'subscription-manager.js' });
  return window.SubscriptionManager.PLANS;
})();

const PLANOS = ['free', 'starter', 'pro', 'business'];

describe('home × backend', () => {
  test('Free: até N contatos e até N tarefas', () => {
    expect(CARDS.free).toContain(`até ${milhar(PLAN_LIMITS.free.contacts)} contatos`);
    expect(CARDS.free).toContain(`até ${milhar(PLAN_LIMITS.free.tasks)} tarefas`);
  });

  test('Starter: CRM até N contatos e N tarefas', () => {
    expect(CARDS.starter).toContain(
      `CRM até ${milhar(PLAN_LIMITS.starter.contacts)} contatos e ${milhar(PLAN_LIMITS.starter.tasks)} tarefas`
    );
  });

  test('Pro: "CRM ilimitado" = contatos e tarefas sem teto no backend', () => {
    expect(CARDS.pro).toMatch(/CRM ilimitado/);
    expect(PLAN_LIMITS.pro.contacts).toBe(-1);
    expect(PLAN_LIMITS.pro.tasks).toBe(-1);
  });

  test('Pro: disparo em massa até N mensagens por dia', () => {
    expect(CARDS.pro).toContain(
      `Até ${milhar(PLAN_LIMITS.pro.bulk_contacts_per_day)} mensagens por dia`
    );
  });

  test('Business: disparo em massa até N/dia e "Tudo do Pro" (CRM sem teto)', () => {
    expect(CARDS.business).toContain(
      `até ${milhar(PLAN_LIMITS.business.bulk_contacts_per_day)}/dia`
    );
    expect(CARDS.business).toMatch(/Tudo do Pro/);
    expect(PLAN_LIMITS.business.contacts).toBe(-1);
    expect(PLAN_LIMITS.business.tasks).toBe(-1);
  });
});

describe('extensão × backend', () => {
  test.each(PLANOS)('%s: teto de contatos', (p) => {
    expect(PLANS_EXT[p].features.maxContacts).toBe(PLAN_LIMITS[p].contacts);
  });

  test.each(PLANOS)('%s: disparo em massa por dia', (p) => {
    expect(PLANS_EXT[p].limits.bulkContactsPerDay).toBe(PLAN_LIMITS[p].bulk_contacts_per_day);
  });
});

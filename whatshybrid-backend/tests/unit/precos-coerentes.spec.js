/**
 * E1 — Preços, cotas e pacotes iguais em TODAS as fontes.
 *
 * Por que existe: em novembro o preço/cota divergiu entre site, painel,
 * backend e extensão cinco vezes (planos em tokens × respostas, "Anual -20%"
 * sem cobrança anual, Business sem cota, resumo do cadastro com preço do
 * Starter para todos...). Cada vez a correção foi manual e alguém só notou
 * olhando a tela. Este teste trava a classe inteira: a VERDADE é o backend
 * (MercadoPagoService.PLAN_PRICES / precoDoPlano e TokenService.PLAN_RESPOSTAS
 * / RESPOSTAS_TRIAL / TOKEN_PACKAGES) e toda outra fonte é conferida contra
 * ela. Se alguém mudar um preço no backend e esquecer a home, ou o contrário,
 * a CI acusa — e diz qual fonte e qual valor.
 *
 * Fora do teste, de propósito: o plano `enterprise` da extensão
 * (subscription-manager.js, R$ 249,90 / 2.000) é o plano INTERNO que a chave
 * mestra ativa — não é vendido e não aparece em tela nenhuma.
 */
const fs = require('fs');
const path = require('path');

const mp = require('../../src/services/MercadoPagoService');
const ts = require('../../src/services/TokenService');

const BACKEND = path.resolve(__dirname, '../..');
const PUB = path.join(BACKEND, 'public');
const EXT = path.resolve(BACKEND, '../whatshybrid-extension');

const ler = (p) => fs.readFileSync(p, 'utf8');
// HTML → texto corrido, para frases que atravessam <strong>, <li> etc.
const texto = (html) =>
  html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&aacute;/g, 'á')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ');

// 49.9 → "49,90" · 2999 → "2.999,00" · 10000 → "10.000"
const milhar = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
const brl = (n) => {
  const [int, dec] = Number(n).toFixed(2).split('.');
  return `${milhar(int)},${dec}`;
};

const PLANOS = ['starter', 'pro', 'business'];
const NOME = { starter: 'Starter', pro: 'Pro', business: 'Business' };
const mensal = (p) => mp.PLAN_PRICES[p];
const anual = (p) => mp.precoDoPlano(p, 'annual');
const respostas = (p) => ts.PLAN_RESPOSTAS[p];
const MESES_GRATIS = 12 - mp.MESES_COBRADOS_NO_ANUAL;
const PACOTES = Object.values(ts.TOKEN_PACKAGES)
  .map((k) => ({ respostas: k.respostas, reais: k.price_brl_cents / 100 }))
  .sort((a, b) => a.respostas - b.respostas);

describe('a verdade (backend) está inteira', () => {
  test('os três planos pagos têm preço mensal, anual e cota', () => {
    for (const p of PLANOS) {
      expect(mensal(p)).toBeGreaterThan(0);
      expect(anual(p)).toBe(Number((mensal(p) * mp.MESES_COBRADOS_NO_ANUAL).toFixed(2)));
      expect(respostas(p)).toBeGreaterThan(0);
    }
    expect(PACOTES.length).toBeGreaterThan(0);
  });
});

describe('home (index.html)', () => {
  const html = ler(path.join(PUB, 'index.html'));
  const ini = html.indexOf('id="pricing"');
  const fim = html.indexOf('id="faq"', ini);
  const pricing = html.slice(ini, fim);
  const pricingTxt = texto(pricing);

  test('cards: preço mensal e equivalente mensal do anual, na ordem Starter/Pro/Business', () => {
    const m = [...pricing.matchAll(/data-mensal="([^"]+)"/g)].map((x) => x[1]);
    const a = [...pricing.matchAll(/data-anual="([^"]+)"/g)].map((x) => x[1]);
    expect(m).toEqual(PLANOS.map((p) => brl(mensal(p))));
    expect(a).toEqual(PLANOS.map((p) => brl(anual(p) / 12)));
  });

  test('notas do anual: total cobrado e economia', () => {
    const notas = [
      ...pricing.matchAll(
        /R\$ ([\d.]+,\d{2}) cobrados por ano — <strong>economia de R\$ ([\d.]+,\d{2})/g
      ),
    ].map((x) => [x[1], x[2]]);
    expect(notas).toEqual(PLANOS.map((p) => [brl(anual(p)), brl(mensal(p) * 12 - anual(p))]));
  });

  test('selo do anual = meses grátis do backend', () => {
    const selo = pricing.match(/pricing-toggle-badge">(\d+) meses gr/);
    expect(selo && Number(selo[1])).toBe(MESES_GRATIS);
  });

  test('cotas nos cards e os multiplicadores anunciados', () => {
    expect(pricingTxt).toContain(`${milhar(respostas('starter'))} respostas da IA por mês`);
    expect(pricingTxt).toContain(`${milhar(respostas('pro'))} respostas por mês`);
    expect(pricingTxt).toContain(`${milhar(respostas('business'))} respostas da IA por mês`);
    expect(pricingTxt).toContain(
      `${respostas('pro') / respostas('starter')}× mais respostas da IA`
    );
    expect(pricingTxt).toContain(`com ${respostas('business') / respostas('pro')}× mais respostas`);
  });

  test('trial e pacote mínimo citados na seção de planos', () => {
    expect(pricingTxt).toContain(`${ts.RESPOSTAS_TRIAL} respostas da IA`);
    const menor = PACOTES[0];
    expect(pricingTxt).toContain(
      `a partir de ${milhar(menor.respostas)} respostas por R$ ${menor.reais}`
    );
  });

  test('tabela de preços em JS (link do cupom/ciclo) = PLAN_PRICES', () => {
    const js = html.match(/var PLAN_PRICES = (\{[^}]+\})/);
    expect(js).not.toBeNull();
    // eslint-disable-next-line no-new-func
    expect(new Function(`return ${js[1]}`)()).toEqual(mp.PLAN_PRICES);
  });

  test('FAQ: cotas, pacote mínimo e a conta do anual', () => {
    const faq = texto(html.slice(fim));
    expect(faq).toContain(
      `${milhar(respostas('starter'))} no Starter, ${milhar(respostas('pro'))} no Pro e ${milhar(respostas('business'))} no Business`
    );
    expect(faq).toContain(
      `a partir de ${milhar(PACOTES[0].respostas)} respostas por R$ ${PACOTES[0].reais}`
    );
    expect(faq).toContain(
      `Você paga ${mp.MESES_COBRADOS_NO_ANUAL} meses e usa 12 — os ${MESES_GRATIS} meses grátis`
    );
    for (const p of PLANOS) {
      expect(faq).toContain(`de R$ ${brl(mensal(p) * 12)} para R$ ${brl(anual(p))}`);
      expect(faq).toContain(`R$ ${brl(anual(p) / 12)} por mês`);
    }
  });
});

describe('cadastro (signup.html)', () => {
  const html = ler(path.join(PUB, 'signup.html'));

  test.each(PLANOS)('%s: preço, rótulos e cota do card de escolha', (p) => {
    const card = html.match(
      new RegExp(`<div class="plan-option[^"]*" data-plan="${p}"[\\s\\S]*?</ul>`)
    );
    expect(card).not.toBeNull();
    const c = card[0];
    expect(c).toContain(`data-price="${mensal(p).toFixed(2)}"`);
    expect(c).toContain(`data-price-label="R$ ${brl(mensal(p))}/mês"`);
    expect(c).toContain(`data-price-anual="${anual(p).toFixed(2)}"`);
    expect(c).toContain(`data-price-label-anual="R$ ${brl(anual(p))}/ano"`);
    expect(texto(c)).toContain(`${milhar(respostas(p))} respostas da IA/mês`);
  });

  test('trial anunciado = RESPOSTAS_TRIAL', () => {
    expect(texto(html)).toContain(`7 dias grátis com ${ts.RESPOSTAS_TRIAL} respostas da IA`);
  });
});

describe('painel (dashboard.html)', () => {
  test('PRECOS = preço mensal, anual e cota do backend', () => {
    const js = ler(path.join(PUB, 'dashboard.html')).match(/const PRECOS = (\{[\s\S]*?\n {2}\});/);
    expect(js).not.toBeNull();
    // eslint-disable-next-line no-new-func
    const PRECOS = new Function(`return ${js[1]}`)();
    for (const p of PLANOS) {
      expect(PRECOS[p.toUpperCase()]).toEqual({
        mensal: mensal(p),
        anual: anual(p),
        respostas: respostas(p),
      });
    }
    expect(PRECOS.FREE.respostas).toBe(respostas('free'));
  });
});

describe('ajuda (help.html)', () => {
  const txt = texto(ler(path.join(PUB, 'help.html')));

  test.each(PLANOS)('%s: preço e cota no guia de respostas', (p) => {
    expect(txt).toContain(`${NOME[p]} R$ ${brl(mensal(p))}/mês: ${milhar(respostas(p))} respostas`);
  });

  test('totais do anual', () => {
    expect(txt).toContain(
      `R$ ${brl(anual('starter'))}, R$ ${brl(anual('pro'))} e R$ ${brl(anual('business'))} no ano`
    );
  });

  test('trial e cada pacote avulso', () => {
    expect(txt).toContain(`${ts.RESPOSTAS_TRIAL} respostas para você testar`);
    for (const k of PACOTES)
      expect(txt).toContain(`${milhar(k.respostas)} respostas — R$ ${brl(k.reais)}`);
  });
});

describe('termos de uso (terms.html)', () => {
  test('cotas vigentes da cláusula de respostas', () => {
    const txt = texto(ler(path.join(PUB, 'terms.html')));
    expect(txt).toContain(
      `Starter ${milhar(respostas('starter'))}, Pro ${milhar(respostas('pro'))} e Business ${milhar(respostas('business'))} respostas por mês`
    );
  });
});

describe('extensão (subscription-manager.js)', () => {
  const src = ler(path.join(EXT, 'modules', 'subscription-manager.js'));

  test.each(PLANOS)('%s: preço e cota do plano', (p) => {
    const bloco = src.match(
      new RegExp(`\\n\\s{4}${p}: \\{[\\s\\S]*?price: ([\\d.]+)[\\s\\S]*?aiCredits: (\\d+)`)
    );
    expect(bloco).not.toBeNull();
    expect(Number(bloco[1])).toBe(mensal(p));
    expect(Number(bloco[2])).toBe(respostas(p));
  });

  test('cota do trial local = RESPOSTAS_TRIAL do backend', () => {
    const t = src.match(/trialAICredits: (\d+)/);
    expect(t && Number(t[1])).toBe(ts.RESPOSTAS_TRIAL);
  });
});

/**
 * E1-7 — mês da assinatura anual (utils/cotaAnual.js): os casos de calendário.
 *
 * A cota do anual renova no aniversário mensal da compra. O cron roda às
 * 03:00 de Brasília (06:00 UTC), por isso o mês vira à 00:00 UTC do dia do
 * aniversário — a renovação sai na madrugada do próprio dia.
 */
const { somaMeses, mesDaAssinaturaAnual, chaveCotaAnual } = require('../../src/utils/cotaAnual');

const fimDe = (inicioIso) => somaMeses(new Date(inicioIso), 12).toISOString();
const em = (iso) => new Date(iso);

describe('mesDaAssinaturaAnual', () => {
  test('mês 0 do pagamento até a véspera do 1º aniversário', () => {
    const fim = fimDe('2027-01-15T15:00:00Z');
    expect(mesDaAssinaturaAnual(fim, em('2027-01-15T15:00:00Z'))).toBe(0);
    expect(mesDaAssinaturaAnual(fim, em('2027-02-14T23:59:59Z'))).toBe(0);
    expect(mesDaAssinaturaAnual(fim, em('2027-02-15T00:00:00Z'))).toBe(1);
  });

  test('mês 11 no último mês; 12 só na manhã do último dia, antes da hora do fim', () => {
    const fim = fimDe('2027-01-15T15:00:00Z');
    expect(mesDaAssinaturaAnual(fim, em('2027-12-15T06:00:00Z'))).toBe(11);
    expect(mesDaAssinaturaAnual(fim, em('2028-01-14T23:00:00Z'))).toBe(11);
    expect(mesDaAssinaturaAnual(fim, em('2028-01-15T06:00:00Z'))).toBe(12);
  });

  test('compra no dia 31: o aniversário de fevereiro cai no dia 28', () => {
    const fim = fimDe('2027-01-31T12:00:00Z');
    expect(mesDaAssinaturaAnual(fim, em('2027-02-27T06:00:00Z'))).toBe(0);
    expect(mesDaAssinaturaAnual(fim, em('2027-02-28T06:00:00Z'))).toBe(1);
    expect(mesDaAssinaturaAnual(fim, em('2027-03-30T06:00:00Z'))).toBe(1);
    expect(mesDaAssinaturaAnual(fim, em('2027-03-31T06:00:00Z'))).toBe(2);
  });

  test('pagou adiantado (o período começa depois): mês negativo até começar', () => {
    const fim = '2028-02-10T12:00:00.000Z'; // período 10/02/2027 → 10/02/2028
    expect(mesDaAssinaturaAnual(fim, em('2027-01-26T06:00:00Z'))).toBeLessThan(0);
    expect(mesDaAssinaturaAnual(fim, em('2027-02-10T06:00:00Z'))).toBe(0);
  });

  test('cron diário no período inteiro: exatamente os meses 0 a 11', () => {
    const fim = fimDe('2027-01-15T15:00:00Z');
    const meses = new Set();
    for (let d = em('2027-01-16T06:00:00Z'); d < em(fim); d = new Date(d.getTime() + 86400000)) {
      const k = mesDaAssinaturaAnual(fim, d);
      if (k >= 0 && k <= 11) meses.add(k);
    }
    expect([...meses].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });
});

test('a chave muda por período e por mês, e nunca coincide com a do calendário', () => {
  const fim = '2028-01-15T15:00:00.000Z';
  expect(chaveCotaAnual('ws', fim, 0)).toBe('anual:ws:ate-2028-01-15:m0');
  expect(chaveCotaAnual('ws', fim, 1)).not.toBe(chaveCotaAnual('ws', fim, 0));
  expect(chaveCotaAnual('ws', '2029-01-15T15:00:00.000Z', 0)).not.toBe(
    chaveCotaAnual('ws', fim, 0)
  );
  expect(chaveCotaAnual('ws', fim, 0)).not.toMatch(/^anual:ws:\d{4}-\d{2}$/);
});

/**
 * Estouro da fila do autopilot não pode ser silencioso.
 *
 * O teto (CONFIG.maxQueue, 50) existe de propósito: não dá para acumular
 * mensagem sem fim na memória da aba. O problema era OUTRO — o corte joga fora
 * as mensagens MAIS ANTIGAS (quem esperou mais é quem fica sem resposta) e
 * fazia isso sem log, sem estatística e sem evento. Numa rajada o dono nunca
 * ficava sabendo que conversas foram ignoradas.
 *
 * Este teste não muda o teto: exige que o descarte APAREÇA.
 */
const assert = require('node:assert');
const { test } = require('../_harness');
const { makeEnv, loadAutopilot, incoming, waitFor, FAST } = require('./_autopilot-env');

test('fila cheia: o descarte das mais antigas é contado, logado e avisado', async () => {
  const env = makeEnv({
    // nunca responde: as mensagens ficam empilhadas na fila, que é o que
    // queremos exercitar.
    process: () => new Promise(() => {}),
  });
  const avisos = [];
  const eventos = [];
  // _autopilot-env.js não injeta `console` no ambiente, então o módulo usa o
  // console global do Node — é esse que precisa ser capturado.
  const warnOriginal = console.warn;
  console.warn = (...a) => avisos.push(a.map(String).join(' '));
  env.window.EventBus.on('autopilot:queue-overflow', (d) => eventos.push(d));

  const AP = loadAutopilot(env);
  try {
    AP.setConfig(FAST);
    await AP.start();

    const TETO = AP.getConfig().maxQueue;
    const EXCEDENTE = 5;
    for (let i = 0; i < TETO + EXCEDENTE; i++) {
      env.window.EventBus.emit('message:received', incoming('551190000' + String(1000 + i), 'pergunta ' + i, i));
    }
    await waitFor(() => eventos.length > 0, 8000);

    const stats = AP.getStats();
    assert.ok(
      eventos.length > 0,
      'a fila passou do teto e nenhum evento autopilot:queue-overflow foi emitido — ' +
      'mensagens descartadas em silêncio'
    );
    assert.ok(
      avisos.some((a) => /Fila cheia/i.test(a)),
      'nenhum aviso no console sobre a fila cheia'
    );
    assert.ok(
      (stats.droppedQueueOverflow || 0) > 0,
      'o descarte não entrou nas estatísticas (droppedQueueOverflow=' + stats.droppedQueueOverflow + ')'
    );
    const totalDescartado = eventos.reduce((s, e) => s + e.dropped, 0);
    assert.strictEqual(
      totalDescartado, EXCEDENTE,
      `descartou ${totalDescartado} mensagem(ns), esperado ${EXCEDENTE} (o excedente do teto de ${TETO})`
    );
    assert.ok(
      Array.isArray(eventos[0].chatIds) && eventos[0].chatIds.length > 0,
      'o evento precisa dizer QUAIS conversas ficaram sem resposta'
    );
  } finally {
    console.warn = warnOriginal;
    env.restore();
  }
});

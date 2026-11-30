#!/usr/bin/env node
/**
 * Auditoria IA — o SERVIDOR respeita o teto de 35 s?
 *
 * O contrato (ver routes/ai-v2.js, waitQueuedJob):
 *   prazo de LLM 25 s < teto do servidor 35 s < cliente 40 s < proxy 50 s
 *
 * Aqui medimos a rota real com o provedor artificialmente lento, em faixas que
 * antes quebravam a cadeia. O que precisa valer SEMPRE: a rota responde em
 * menos que o prazo do cliente (40 s). Se responder depois, a resposta é
 * concluída e paga no servidor e descartada no cliente — que é o defeito que
 * esta auditoria foi corrigir.
 *
 * Uso (na raiz, com backend e provedor falso no ar):
 *   node audit/harness/ia-orcamento.js [backend] [fake]
 * Sai com código 1 se qualquer faixa estourar o prazo do cliente.
 */
'use strict';
const B = process.argv[2] || 'http://127.0.0.1:3000';
const F = process.argv[3] || 'http://127.0.0.1:18080';

const PRAZO_CLIENTE_MS = 40000;   // backend-client.js CONFIG.AI_REQUEST_TIMEOUT
const TETO_SERVIDOR_MS = 35000;   // routes/ai-v2.js AI_QUEUE_WAIT_MS

async function http(method, url, body, token) {
  const r = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(180000),
  });
  return { status: r.status, json: await r.json().catch(() => null) };
}
const nChamadas = async () => (await (await fetch(`${F}/__log`)).json()).length;

(async () => {
  const su = await http('POST', `${B}/api/v1/auth/signup`, {
    email: `orc${Date.now()}@audit.test`, password: 'Audit#Senha2026',
    name: 'Loja Orcamento', company: 'Loja Orcamento', plan: 'pro',
  });
  if (!su.json?.accessToken) { console.error('signup falhou: ' + su.status); process.exit(1); }
  const tok = su.json.accessToken;

  // Cada sugestão faz DUAS chamadas sequenciais ao provedor (classificador de
  // intenção e geração) — medido no provedor falso. Por isso o atraso por
  // chamada é ~metade do tempo total que queremos exercitar.
  const faixas = [
    { nome: 'provedor rápido (controle)', atraso: 200 },
    { nome: 'provedor em 8s por chamada (~16s no total)', atraso: 8000 },
    { nome: 'provedor em 14s por chamada (~28s, perto do prazo de LLM)', atraso: 14000 },
    { nome: 'provedor em 20s por chamada (estoura o prazo de LLM de 25s)', atraso: 20000 },
  ];

  let falhas = 0;
  for (const f of faixas) {
    await fetch(`${F}/__reset`);
    await fetch(`${F}/__delay?ms=${f.atraso}`);
    const antes = await nChamadas();
    const t = Date.now();
    let r;
    try {
      r = await http('POST', `${B}/api/v2/ai/process`, {
        chatId: '5511955554444@c.us', message: 'Vocês entregam em Curitiba e qual o prazo?', language: 'pt-BR',
      }, tok);
    } catch (e) {
      r = { status: 'ERRO', json: { erro: e.message } };
    }
    const ms = Date.now() - t;
    const depois = await nChamadas();
    const dentroDoCliente = ms < PRAZO_CLIENTE_MS;
    if (!dentroDoCliente) falhas++;
    console.log(
      `${dentroDoCliente ? 'OK   ' : 'FALHA'} ${f.nome}\n` +
      `        respondeu em ${(ms / 1000).toFixed(1)}s · status ${r.status} · ` +
      `${depois - antes} chamada(s) ao provedor · ` +
      `teto do servidor ${TETO_SERVIDOR_MS / 1000}s · prazo do cliente ${PRAZO_CLIENTE_MS / 1000}s` +
      (r.status === 200 ? '' : `\n        corpo: ${JSON.stringify(r.json).slice(0, 180)}`)
    );
  }
  await fetch(`${F}/__delay?ms=0`);
  console.log(`\n${faixas.length} faixa(s), ${falhas} falha(s)`);
  process.exit(falhas ? 1 : 0);
})().catch(async (e) => {
  console.error(e);
  try { await fetch(`${F}/__delay?ms=0`); } catch (_) {}
  process.exit(1);
});

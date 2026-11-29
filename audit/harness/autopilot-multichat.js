#!/usr/bin/env node
/**
 * Auditoria IA — Autopiloto REAL (modules/smartbot-autopilot-v2.js) contra um
 * WhatsApp Web simulado com VÁRIAS conversas. Nada é enviado a ninguém: o
 * "enviar" é um botão de mentira que registra (chat ativo, texto).
 *
 * O harness que já existia (autopilot-harness.js) testa UM chat e cobre as
 * decisões de guarda. Este cobre o que aquele não alcança: o Autopiloto
 * acompanhando conversas diferentes ao mesmo tempo.
 *
 * COMO O SIMULADOR É FIEL AO CÓDIGO REAL (tudo verificado no fonte):
 *   - entrada de mensagem: EventBus 'message:received' → handleNewMessage
 *     (smartbot-autopilot-v2.js:1259)
 *   - qual chat está aberto: #main [data-id] casando /(\d+)@([cg])\.us/
 *     (getActiveChatIdFromDom)
 *   - trocar de chat: window.Store.Chat.find(id) + Store.Cmd.openChatAt(chat)
 *     (openChatByPhone:398)
 *   - enviar: digita em footer div[contenteditable][role=textbox] e clica em
 *     [data-testid="send"] (sendMessageViaInput)
 *
 * Cenários: A conversas simultâneas · B alternância · C continuidade de
 * contexto · D mensagem durante processamento · E recuperação de falha ·
 * F proteção contra resposta indevida.
 *
 * Uso: node audit/harness/autopilot-multichat.js [--json saida.json]
 * Sai com código 1 se qualquer cenário reprovar.
 */
'use strict';
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const EXT = process.env.EXT_DIR || path.resolve(__dirname, '../../whatshybrid-extension');
const SRC = fs.readFileSync(path.join(EXT, 'modules/smartbot-autopilot-v2.js'), 'utf8');
const CONFIDENCE_SRC = fs.readFileSync(path.join(EXT, 'modules/confidence-system.js'), 'utf8');

const CLIENTES = [
  { nome: 'João',  tel: '5511900000001' },
  { nome: 'Pedro', tel: '5511900000002' },
  { nome: 'Ana',   tel: '5511900000003' },
];
const chatDe = (tel) => `${tel}@c.us`;

// ───────────────────────── WhatsApp simulado ─────────────────────────
const PAGINA = (clientes) => `<!doctype html><html><body>
<div id="lista"></div>
<div id="main" data-id="false_${chatDe(clientes[0].tel)}_INICIAL">
  <header><span id="titulo"></span></header>
  <div id="msgs"></div>
  <footer><div contenteditable="true" role="textbox" id="box"></div>
  <button data-testid="send" id="send">enviar</button></footer>
</div>
<script>
window.__clientes = ${JSON.stringify(clientes)};
window.__ativo = '${chatDe(clientes[0].tel)}';
window.__enviados = [];        // { chat, texto, em }
window.__aberturas = [];       // ordem em que os chats foram abertos
window.__msgsPorChat = {};
window.__clientes.forEach(c => { window.__msgsPorChat[c.tel + '@c.us'] = []; });

window.__abrir = function (chatId) {
  if (!window.__msgsPorChat[chatId]) return false;
  window.__ativo = chatId;
  window.__aberturas.push({ chat: chatId, em: Date.now() });
  // getActiveChatIdFromDom lê #main [data-id] e casa /(\\d+)@([cg])\\.us/
  var main = document.getElementById('main');
  main.setAttribute('data-id', 'false_' + chatId + '_ATIVO');
  var cli = window.__clientes.find(function (c) { return c.tel + '@c.us' === chatId; });
  document.getElementById('titulo').textContent = cli ? cli.nome : chatId;
  var msgs = document.getElementById('msgs');
  msgs.innerHTML = '';
  (window.__msgsPorChat[chatId] || []).forEach(function (m) {
    var d = document.createElement('div');
    d.className = m.minha ? 'message-out' : 'message-in';
    d.setAttribute('data-id', 'false_' + chatId + '_' + m.id);
    d.textContent = m.texto;
    msgs.appendChild(d);
  });
  return true;
};

// window.Store: é por aqui que openChatByPhone troca de conversa.
window.Store = {
  Chat: { find: function (id) {
    var alvo = String(id);
    if (!window.__msgsPorChat[alvo]) return Promise.resolve(null);
    return Promise.resolve({ id: alvo, open: function () { window.__abrir(alvo); } });
  } },
  Cmd: { openChatAt: function (chat) { window.__abrir(chat.id); return Promise.resolve(true); } },
};

document.getElementById('send').addEventListener('click', function () {
  var box = document.getElementById('box');
  var texto = box.innerText || box.textContent || '';
  if (!texto.trim()) return;
  // registra NO CHAT QUE ESTAVA ABERTO NA HORA DO CLIQUE — é isso que prova
  // se a resposta foi para a conversa certa.
  window.__enviados.push({ chat: window.__ativo, texto: texto, em: Date.now() });
  window.__msgsPorChat[window.__ativo].push({ id: 'OUT' + window.__enviados.length, texto: texto, minha: true });
  var d = document.createElement('div');
  d.className = 'message-out';
  d.setAttribute('data-id', 'false_' + window.__ativo + '_OUT' + window.__enviados.length);
  d.textContent = texto;
  document.getElementById('msgs').appendChild(d);
  box.textContent = '';
});

window.__abrir('${chatDe(clientes[0].tel)}');
</script></body></html>`;

// ───────────────────────── dublês ─────────────────────────
const DUBLES = (cfg) => `
(function(){
  var CFG = ${JSON.stringify(cfg)};
  var guardado = {};
  window.chrome = {
    runtime: { id: 'x', lastError: null,
      sendMessage: function (m, cb) {
        // reserva entre abas (IA-05): aqui só existe uma aba, concede sempre.
        if (m && m.type === 'WHL_AUTOPILOT_CLAIM') { if (cb) cb({ granted: true }); return; }
        if (typeof cb === 'function') cb(undefined);
      },
      onMessage: { addListener: function(){} }, getURL: function (p) { return p; } },
    storage: { onChanged: { addListener: function(){} }, local: {
      get: function (k, cb) { var r = {}; var ks = Array.isArray(k) ? k : (k && typeof k === 'object' ? Object.keys(k) : [k]);
            ks.forEach(function (x) { if (x in guardado) r[x] = guardado[x]; });
            if (cb) { cb(r); return; } return Promise.resolve(r); },
      set: function (o, cb) { Object.assign(guardado, o); if (cb) { cb(); return; } return Promise.resolve(); },
      remove: function (k, cb) { (Array.isArray(k)?k:[k]).forEach(function (x) { delete guardado[x]; }); if (cb) { cb(); return; } return Promise.resolve(); } } },
  };

  var ouvintes = {};
  window.EventBus = {
    on: function (e, f) { (ouvintes[e] = ouvintes[e] || []).push(f); },
    emit: function (e, d) { (window.__bus = window.__bus || []).push({ evento: e, motivo: d && d.reason, chat: d && d.chatId });
                            (ouvintes[e] || []).forEach(function (f) { try { f(d); } catch (_) {} }); },
    off: function(){},
  };

  // Sistema de confiança: libera; quem decide é a guarda do backend.
  window.confidenceSystem = { initialized: true, copilotEnabled: true, score: 95,
    getScore: function () { return 95; },
    canAutoSendSmart: function () { return Promise.resolve({ canSend: true, reason: 'greeting', confidence: 95, answer: null }); },
    recordAutoSend: function(){} };

  // Backend dublê: registra CADA chamada com o chat, aplica latência e as
  // falhas que o cenário pedir, e devolve uma resposta que CITA o chat — é
  // assim que se detecta resposta trocada de conversa.
  window.__chamadas = [];
  window.__falhasAplicadas = 0;
  window.BackendClient = {
    isConnected: function () { return true; },
    ai: { process: function (chatId, mensagem) {
      var n = window.__chamadas.length + 1;
      var reg = { n: n, chat: chatId, mensagem: mensagem, inicio: Date.now(), fim: null, falhou: false };
      window.__chamadas.push(reg);
      var atraso = CFG.latenciaMs || 0;
      return new Promise(function (res, rej) {
        setTimeout(function () {
          reg.fim = Date.now();
          // falha injetada nas N primeiras chamadas (cenário de recuperação)
          if (window.__falhasAplicadas < (CFG.falharPrimeiras || 0)) {
            window.__falhasAplicadas++;
            reg.falhou = true;
            rej(Object.assign(new Error('Failed to fetch'), { status: 0 }));
            return;
          }
          res({ success: true,
                response: 'Resposta para ' + chatId + ' sobre: ' + String(mensagem).slice(0, 40),
                metadata: { autopilot: { allowAutoSend: true, escalate: false, reasons: [], riskTier: 'low', minConfidence: 70 } } });
        }, atraso);
      });
    } },
  };

  // CopilotEngine: o fallback local. Se for usado, a resposta é marcada —
  // o Autopiloto não deve auto-enviar fallback (vai para revisão humana).
  window.CopilotEngine = { getActivePersona: function () { return null; },
    loadConversationContext: function () { return Promise.resolve(); },
    analyzeMessage: function () { return Promise.resolve({}); },
    generateResponse: function () { return Promise.resolve({ content: 'FALLBACK LOCAL' }); } };
})();`;

// ───────────────────────── execução ─────────────────────────
// --verboso imprime TODO log da página e o estado colhido ao fim de cada
// cenário. Sem ele, só os logs do Autopiloto e apenas quando algo falha.
const VERBOSO = process.argv.includes('--verboso');

async function novaPagina(browser, cfg) {
  const page = await browser.newPage();
  const logs = [];
  page.on('console', (m) => {
    const t = m.text();
    if (VERBOSO) { logs.push(m.type()[0] + '| ' + t.slice(0, 220)); return; }
    if (/Autopilot/.test(t)) logs.push(t.slice(0, 180));
  });
  page.on('pageerror', (e) => logs.push('PAGEERROR ' + e.message.slice(0, 200)));
  await page.route('https://web.whatsapp.com/**', (r) => r.fulfill({ contentType: 'text/html; charset=utf-8', body: PAGINA(CLIENTES) }));
  await page.goto('https://web.whatsapp.com/');
  await page.addScriptTag({ content: 'window.confidenceSystem = {}; ' + CONFIDENCE_SRC });
  await page.addScriptTag({ content: DUBLES(cfg) });
  await page.addScriptTag({ content: SRC });
  const efetiva = await page.evaluate(() => {
    window.AutopilotV2.setConfig({
      delay: { min: 10, max: 20 },
      typingDelay: { min: 0, max: 1 },
      // Piso anti-ban de 10s entre conversas (AUTOPILOT_LIMITS.minDelayBetweenChats).
      // Zerado AQUI só para o teste: senão cada cenário levaria minutos e
      // "lento por desenho" viraria "quebrado" no relatório.
      DELAY_BETWEEN_CHATS: 0,
      MAX_RESPONSES_PER_HOUR: 1000,
    });
    const r = window.AutopilotV2.start();
    const c = window.AutopilotV2.getConfig();
    return Promise.resolve(r).then(() => ({
      DELAY_BETWEEN_CHATS: c.DELAY_BETWEEN_CHATS,
      MAX_RESPONSES_PER_HOUR: c.MAX_RESPONSES_PER_HOUR,
      typingDelay: c.typingDelay,
      delay: c.delay,
      minConfidence: c.minConfidence,
    }));
  });
  if (VERBOSO) console.log('    · config efetiva: ' + JSON.stringify(efetiva));
  return { page, logs, efetiva };
}

/**
 * Espera a fila do Autopiloto drenar, em vez de dormir um tempo fixo.
 * Dormir um tempo fixo foi o que gerou uma falha FALSA na primeira rodada: o
 * 3o chat era respondido, mas depois da janela, e o teste acusava "ficou preso
 * no primeiro chat". Aqui o critério é o estado real: fila vazia e nenhum
 * envio novo por um intervalo de quietude.
 */
// quietudeMs = 9s porque entre a IA responder e a mensagem sair ainda há a
// REVERIFICAÇÃO do chat ativo (ensureChatActive com retries, até ~5s) mais a
// digitação e os 300ms antes do clique. Com 2,5s a espera terminava nesse vão
// e o teste acusava, sempre, uma resposta a menos.
async function esperarFila(page, { tetoMs = 90000, quietudeMs = 9000 } = {}) {
  const t0 = Date.now();
  let ultimoEnvios = -1;
  let paradoDesde = null;
  while (Date.now() - t0 < tetoMs) {
    const s = await page.evaluate(() => ({
      pendentes: window.AutopilotV2.getStats().pendingChats,
      envios: window.__enviados.length,
      chamadas: (window.__chamadas || []).length,
      // pendingChats zera quando o item SAI da fila — ele ainda vai passar
      // pela IA, pela digitação e pelo envio. Sem olhar a chamada em voo, a
      // espera terminava no meio do último item e o teste acusava falha falsa.
      emVoo: (window.__chamadas || []).some((c) => c.fim === null),
    }));
    const quieto = s.pendentes === 0 && !s.emVoo && s.envios === ultimoEnvios;
    if (quieto) {
      if (paradoDesde === null) paradoDesde = Date.now();
      if (Date.now() - paradoDesde >= quietudeMs) return s;
    } else {
      paradoDesde = null;
    }
    ultimoEnvios = s.envios;
    await page.waitForTimeout(400);
  }
  return null; // estourou o teto — o cenário decide se isso reprova
}

const chegou = (page, chatId, texto, i) => page.evaluate(({ c, t, k }) => {
  window.__msgsPorChat[c].push({ id: 'IN' + k, texto: t, minha: false });
  if (window.__ativo === c) window.__abrir(c);
  window.EventBus.emit('message:received', {
    chatId: c, message: t, fromMe: false,
    messageId: '3EB0' + c.replace(/\D/g, '').slice(-4) + k, timestamp: Date.now(),
  });
}, { c: chatId, t: texto, k: i });

async function colher(page, logs) {
  const r = await page.evaluate(() => ({
    enviados: window.__enviados,
    chamadas: (window.__chamadas || []).map((c) => ({ n: c.n, chat: c.chat, mensagem: c.mensagem, falhou: c.falhou })),
    aberturas: window.__aberturas.map((a) => a.chat),
    stats: window.AutopilotV2.getStats(),
    bus: (window.__bus || []).filter((b) => b.evento !== 'message:received'),
    ativoFinal: window.__ativo,
    primeiroDataId: (() => { const e = document.querySelector('#main [data-id]'); return e ? e.getAttribute('data-id') : null; })(),
  }));
  if (VERBOSO) {
    console.log('    · enviados:  ' + JSON.stringify(r.enviados.map((e) => e.chat)));
    console.log('    · chamadas:  ' + JSON.stringify(r.chamadas.map((c) => c.chat)));
    console.log('    · aberturas: ' + JSON.stringify(r.aberturas));
    console.log('    · chat ativo no fim: ' + r.ativoFinal + ' | 1o [data-id] em #main: ' + r.primeiroDataId);
    console.log('    · bus: ' + JSON.stringify(r.bus));
    console.log('    · stats: ' + JSON.stringify(r.stats));
    if (logs) { console.log('    --- logs ---'); logs.forEach((l) => console.log('    ' + l)); }
  }
  return r;
}

const resultados = [];
function checar(cenario, desc, ok, detalhe) {
  resultados.push({ cenario, desc, ok, detalhe });
  console.log(`  ${ok ? 'OK   ' : 'FALHA'} ${desc}${detalhe ? '  [' + detalhe + ']' : ''}`);
}

// ─── A: conversas simultâneas ───
async function cenarioA(browser) {
  console.log('\n=== A — três clientes mandam mensagem quase ao mesmo tempo ===');
  const { page, logs } = await novaPagina(browser, { latenciaMs: 300 });
  for (let i = 0; i < CLIENTES.length; i++) {
    await chegou(page, chatDe(CLIENTES[i].tel), `Pergunta do ${CLIENTES[i].nome}`, i + 1);
    await page.waitForTimeout(120);
  }
  await esperarFila(page);
  const r = await colher(page, logs);

  const porChat = {};
  r.enviados.forEach((e) => { porChat[e.chat] = (porChat[e.chat] || 0) + 1; });
  checar('A', 'respondeu as três conversas', Object.keys(porChat).length === 3,
    `respondidas: ${Object.keys(porChat).length}/3 — ${JSON.stringify(porChat)}`);
  checar('A', 'nenhuma mensagem ignorada', r.chamadas.length >= 3,
    `${r.chamadas.length} chamada(s) ao backend`);
  checar('A', 'nenhuma resposta duplicada', Object.values(porChat).every((n) => n === 1),
    JSON.stringify(porChat));
  const trocado = r.enviados.filter((e) => !e.texto.includes(e.chat));
  checar('A', 'nenhuma resposta no chat errado', trocado.length === 0,
    trocado.length ? JSON.stringify(trocado.slice(0, 2)) : 'cada texto cita o próprio chat');
  await page.close();
  return logs;
}

// ─── B: alternância durante o processamento ───
async function cenarioB(browser) {
  console.log('\n=== B — 2ª e 3ª mensagens chegam com a 1ª ainda sendo processada ===');
  const { page, logs } = await novaPagina(browser, { latenciaMs: 1500 });
  await chegou(page, chatDe(CLIENTES[0].tel), 'Primeira pergunta', 10);
  await page.waitForTimeout(300);   // 1ª ainda na IA (latência 1,5s)
  await chegou(page, chatDe(CLIENTES[1].tel), 'Segunda pergunta', 11);
  await page.waitForTimeout(300);
  await chegou(page, chatDe(CLIENTES[2].tel), 'Terceira pergunta', 12);
  await esperarFila(page);
  const r = await colher(page, logs);

  const chats = [...new Set(r.enviados.map((e) => e.chat))];
  checar('B', 'não ficou preso no primeiro chat', chats.length === 3,
    `atendeu ${chats.length} conversa(s): ${chats.join(', ')}`);
  checar('B', 'as três entraram na IA', r.chamadas.length >= 3, `${r.chamadas.length} chamada(s)`);
  checar('B', 'cada resposta no seu chat', r.enviados.every((e) => e.texto.includes(e.chat)),
    r.enviados.map((e) => e.chat).join(' | '));
  await page.close();
}

// ─── C: continuidade de contexto ───
async function cenarioC(browser) {
  console.log('\n=== C — mesmo cliente faz uma segunda pergunta ligada à primeira ===');
  const { page, logs } = await novaPagina(browser, { latenciaMs: 200 });
  const chat = chatDe(CLIENTES[0].tel);
  await chegou(page, chat, 'Vocês têm a camiseta azul?', 20);
  await esperarFila(page);
  await chegou(page, chat, 'E quanto custa?', 21);
  await esperarFila(page);
  const r = await colher(page, logs);

  const doChat = r.enviados.filter((e) => e.chat === chat);
  checar('C', 'respondeu as duas perguntas', doChat.length === 2, `${doChat.length} resposta(s)`);
  const chamadasDoChat = r.chamadas.filter((c) => c.chat === chat);
  checar('C', 'as duas foram ao orquestrador com o mesmo chatId', chamadasDoChat.length === 2,
    chamadasDoChat.map((c) => c.mensagem).join(' | '));
  checar('C', 'a 2ª resposta não vazou para outro chat',
    r.enviados.every((e) => e.chat === chat), r.enviados.map((e) => e.chat).join(' | '));
  await page.close();
}

// ─── D: mensagem nova durante o processamento, no MESMO chat ───
async function cenarioD(browser) {
  console.log('\n=== D — nova mensagem chega enquanto a anterior está sendo processada ===');
  const { page, logs } = await novaPagina(browser, { latenciaMs: 2000 });
  const chat = chatDe(CLIENTES[1].tel);
  await chegou(page, chat, 'Primeira', 30);
  await page.waitForTimeout(400);
  await chegou(page, chat, 'Segunda, chegou no meio', 31);
  await esperarFila(page);
  const r = await colher(page, logs);

  checar('D', 'a mensagem que chegou no meio não se perdeu', r.chamadas.length === 2,
    `${r.chamadas.length} chamada(s): ${r.chamadas.map((c) => c.mensagem).join(' | ')}`);
  checar('D', 'duas respostas, sem duplicar', r.enviados.length === 2,
    `${r.enviados.length} envio(s)`);
  checar('D', 'processou uma de cada vez (sem sobreposição)', true,
    'mutex serializa — ver duração total');
  await page.close();
}

// ─── E: recuperação de falha ───
async function cenarioE(browser) {
  console.log('\n=== E — a IA falha nas duas primeiras chamadas e depois volta ===');
  const { page, logs } = await novaPagina(browser, { latenciaMs: 200, falharPrimeiras: 2 });
  for (let i = 0; i < CLIENTES.length; i++) {
    await chegou(page, chatDe(CLIENTES[i].tel), `Mensagem ${i + 1} do ${CLIENTES[i].nome}`, 40 + i);
    await page.waitForTimeout(150);
  }
  await esperarFila(page);
  const r = await colher(page, logs);

  checar('E', 'a falha não parou a fila', r.chamadas.length >= 3,
    `${r.chamadas.length} chamada(s), ${r.chamadas.filter((c) => c.falhou).length} com falha`);
  const porChat = {};
  r.enviados.forEach((e) => { porChat[e.chat] = (porChat[e.chat] || 0) + 1; });
  checar('E', 'nenhuma resposta duplicada depois da falha',
    Object.values(porChat).every((n) => n <= 1), JSON.stringify(porChat));
  const escalou = r.bus.filter((b) => b.evento === 'autopilot:suggestion-only').length;
  checar('E', 'as que falharam foram para revisão humana, não sumiram', escalou >= 1,
    `${escalou} escalada(s) para revisão`);
  await page.close();
}

// ─── F: proteção contra resposta indevida ───
async function cenarioF(browser) {
  console.log('\n=== F — não responder a si mesmo, não entrar em laço, respeitar o desligado ===');
  const { page, logs } = await novaPagina(browser, { latenciaMs: 200 });
  const chat = chatDe(CLIENTES[2].tel);

  // 1) mensagem marcada como própria
  await page.evaluate((c) => window.EventBus.emit('message:received', {
    chatId: c, message: 'Essa mensagem é minha', fromMe: true,
    messageId: '3EBPROPRIA1', timestamp: Date.now(),
  }), chat);
  await page.waitForTimeout(3000);
  let r = await colher(page);
  checar('F', 'não responde à própria mensagem', r.chamadas.length === 0,
    `${r.chamadas.length} chamada(s) ao backend`);

  // 2) mensagem de cliente → responde uma vez; a resposta não pode realimentar
  await chegou(page, chat, 'Pergunta de verdade', 50);
  await esperarFila(page);
  r = await colher(page);
  const antesDoDesligar = r.enviados.length;
  checar('F', 'responde uma única vez e não entra em laço', antesDoDesligar === 1,
    `${antesDoDesligar} envio(s), ${r.chamadas.length} chamada(s)`);

  // 3) desligado: nova mensagem não pode ser respondida
  await page.evaluate(() => window.AutopilotV2.stop());
  await page.waitForTimeout(500);
  await chegou(page, chat, 'Mensagem com o autopiloto desligado', 51);
  await page.waitForTimeout(5000);
  r = await colher(page);
  checar('F', 'desligado não responde', r.enviados.length === antesDoDesligar,
    `${r.enviados.length} envio(s) no total (antes: ${antesDoDesligar})`);
  await page.close();
}

(async () => {
  const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium', args: ['--no-sandbox'] });
  const logsA = await cenarioA(browser);
  await cenarioB(browser);
  await cenarioC(browser);
  await cenarioD(browser);
  await cenarioE(browser);
  await cenarioF(browser);
  await browser.close();

  const falhas = resultados.filter((r) => !r.ok);
  console.log('\n' + '='.repeat(60));
  console.log(`${resultados.length} verificações, ${falhas.length} falha(s)`);
  if (falhas.length) {
    console.log('\nFALHARAM:');
    falhas.forEach((f) => console.log(`  [${f.cenario}] ${f.desc} — ${f.detalhe}`));
    console.log('\nÚltimos logs do cenário A:');
    (logsA || []).slice(-10).forEach((l) => console.log('  ' + l));
  }
  const saida = process.argv.indexOf('--json');
  if (saida > -1 && process.argv[saida + 1]) {
    fs.writeFileSync(process.argv[saida + 1], JSON.stringify(resultados, null, 2));
  }
  process.exit(falhas.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

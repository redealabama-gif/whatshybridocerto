#!/usr/bin/env node
/**
 * Auditoria — clique no ícone da extensão.
 *
 * DEFEITO: fora do WhatsApp Web, clicar no ícone abria uma janelinha de
 * atalhos (popup/popup.html) que não serve para nada ali — todos os recursos
 * dela dependem do WhatsApp aberto, tanto que ela mesma mostra
 * "STATUS: Abra o WhatsApp Web" em vermelho. Dentro do WhatsApp o ícone
 * abre/fecha o painel lateral, e isso está certo.
 *
 * Este harness carrega a extensão REAL num Chromium e verifica o que dá para
 * verificar sem um humano clicando na barra de ferramentas:
 *   1. o service worker sobe sem erro;
 *   2. NÃO existe popup registrado — nem global, nem por aba, nem no WhatsApp
 *      nem fora dele (é isso que garante que a janelinha não aparece mais);
 *   3. o manifest não declara default_popup;
 *   4. há um ouvinte de chrome.action.onClicked registrado.
 *
 * NÃO VERIFICÁVEL AQUI: o clique de verdade na barra de ferramentas. O
 * Playwright não consegue clicar no ícone da extensão, e o painel lateral do
 * Chrome não funciona em modo automatizado. O efeito do clique (focar/abrir o
 * WhatsApp Web) precisa de conferência manual — 10 segundos no Chrome do dono.
 *
 * Uso: node audit/harness/icone-extensao.js
 */
'use strict';
const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');
const os = require('os');

const EXT = path.resolve(__dirname, '../../whatshybrid-extension');

const resultados = [];
const checar = (desc, ok, detalhe) => {
  resultados.push({ desc, ok, detalhe });
  console.log(`  ${ok ? 'OK   ' : 'FALHA'} ${desc}${detalhe ? '  [' + detalhe + ']' : ''}`);
};

(async () => {
  // 1. manifest — checagem estática, não depende do navegador
  const mf = JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));
  checar('manifest não declara default_popup', !('default_popup' in (mf.action || {})),
    JSON.stringify(mf.action));

  const perfil = fs.mkdtempSync(path.join(os.tmpdir(), 'whl-ext-'));
  const ctx = await chromium.launchPersistentContext(perfil, {
    executablePath: '/opt/pw-browsers/chromium',
    args: [
      '--no-sandbox',
      `--disable-extensions-except=${EXT}`,
      `--load-extension=${EXT}`,
    ],
  });

  try {
    // espera o service worker aparecer
    let sw = ctx.serviceWorkers()[0];
    if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 30000 }).catch(() => null);
    checar('service worker da extensão subiu', !!sw, sw ? sw.url().split('/').pop() : 'não apareceu');
    if (!sw) throw new Error('sem service worker — nada mais a verificar');

    const erros = [];
    sw.on('console', (m) => { if (m.type() === 'error') erros.push(m.text().slice(0, 160)); });
    await new Promise((r) => setTimeout(r, 3000));

    // 2. popup global
    const popupGlobal = await sw.evaluate(() => chrome.action.getPopup({}));
    checar('nenhum popup registrado globalmente', popupGlobal === '',
      popupGlobal === '' ? 'vazio' : popupGlobal);

    // 3. popup numa aba que NÃO é o WhatsApp — o caso do defeito
    const aba = await ctx.newPage();
    await aba.goto('https://example.com/', { waitUntil: 'domcontentloaded' }).catch(() => {});
    await new Promise((r) => setTimeout(r, 1500));
    const popupFora = await sw.evaluate(async () => {
      const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
      return { url: t && t.url, popup: await chrome.action.getPopup({ tabId: t && t.id }) };
    });
    checar('fora do WhatsApp não há popup para o ícone abrir',
      popupFora.popup === '',
      `aba=${(popupFora.url || '').slice(0, 40)} popup=${JSON.stringify(popupFora.popup)}`);

    // 4. ouvinte de clique registrado
    const temOuvinte = await sw.evaluate(() => chrome.action.onClicked.hasListeners());
    checar('há ouvinte de chrome.action.onClicked', temOuvinte === true, String(temOuvinte));

    // 5. o alvo do redirecionamento existe e é alcançável pela consulta usada
    const consulta = await sw.evaluate(() => chrome.tabs.query({ url: '*://web.whatsapp.com/*' }).then((t) => t.length));
    checar('consulta por aba do WhatsApp funciona (0 abas agora, sem erro)',
      typeof consulta === 'number', `${consulta} aba(s)`);

    checar('service worker sem erro no console', erros.length === 0,
      erros.length ? erros.slice(0, 2).join(' | ') : 'nenhum');
  } finally {
    await ctx.close().catch(() => {});
    fs.rmSync(perfil, { recursive: true, force: true });
  }

  const falhas = resultados.filter((r) => !r.ok);
  console.log(`\n${resultados.length} verificações, ${falhas.length} falha(s)`);
  console.log('\nNÃO VERIFICÁVEL AQUI: o clique real na barra de ferramentas e o painel');
  console.log('lateral do Chrome não funcionam em navegador automatizado. Conferir à mão:');
  console.log('  no WhatsApp Web  → clicar abre o painel; clicar de novo fecha');
  console.log('  em outra aba     → clicar leva ao WhatsApp Web, sem janelinha nenhuma');
  process.exit(falhas.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

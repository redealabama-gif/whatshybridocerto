#!/usr/bin/env node
/**
 * E3 — ciclo completo com DOIS perfis de Chromium e a extensão REAL (cada um
 * com a própria cópia da extensão e o próprio chrome.storage), contra o
 * servidor de teste:
 *
 *   1. A entra na conta, abre o WhatsApp (simulado: page.route) e, pelas
 *      APIs das telas do painel, cadastra contato (CRM), tarefa e membro da
 *      equipe → a aba do WhatsApp de A sobe (DataSyncManager);
 *   2. B entra na MESMA conta (sessão única: A sai), abre o WhatsApp → a aba
 *      de B restaura → as telas de B mostram (estado dos módulos e o HTML
 *      desenhado no painel);
 *   3. B apaga a tarefa → sobe;
 *   4. A entra de novo, abre o WhatsApp → a tarefa apagada não volta e o
 *      resto continua lá.
 *
 * Não envia mensagem nenhuma: o WhatsApp é uma página falsa servida pelo
 * próprio Playwright.
 * Pré-requisito: backend no ar (audit/harness/start-backend.sh).
 * Uso: node audit/harness/sincronizacao-dois-chromes.js [backend] [saida.json]
 */
'use strict';
const { chromium } = require('playwright');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { page: paginaWhatsApp } = require('./wa-dom');

const B = process.argv[2] || 'http://127.0.0.1:3000';
const SAIDA = process.argv[3] || '';
const SRC = process.env.EXT_DIR || path.resolve(__dirname, '../../whatshybrid-extension');
const espera = (ms) => new Promise((r) => setTimeout(r, ms));

async function http(metodo, url, corpo, token) {
  const r = await fetch(url, {
    method: metodo,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: corpo ? JSON.stringify(corpo) : undefined,
  });
  return { status: r.status, json: await r.json().catch(() => null) };
}

async function computador(nome) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `sync2-${nome}-`));
  const ext = path.join(dir, 'ext');
  fs.cpSync(SRC, ext, { recursive: true, filter: (s) => !s.includes('node_modules') });
  const ctx = await chromium.launchPersistentContext(path.join(dir, 'perfil'), {
    executablePath: process.env.CHROME_PATH || '/opt/pw-browsers/chromium',
    headless: true,
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
  });
  let sw = ctx.serviceWorkers()[0];
  if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 15000 });
  const id = sw.url().split('/')[2];
  await sw.evaluate(async (b) => chrome.storage.local.set({ whl_backend_url: b, whl_backend_client: JSON.stringify({ baseUrl: b }) }), B);
  const chamadas = [];
  ctx.on('request', (r) => {
    if (r.url().includes('/api/v1/sync/')) chamadas.push(`${r.method()} ${new URL(r.url()).pathname}`);
  });
  return { nome, ctx, sw, id, chamadas, painel: null, whatsapp: null };
}

async function abrirPainel(c) {
  if (c.painel) await c.painel.close();
  c.painel = await c.ctx.newPage();
  await c.painel.goto(`chrome-extension://${c.id}/sidepanel.html`);
  await c.painel.waitForFunction(() => window.BackendClient && window.CRMModule && window.TasksModule && window.teamSystem, null, { timeout: 20000 });
  await espera(1500); // init dos módulos (sidepanel-fixes / init.js)
}

async function entrar(c, email, senha) {
  return c.painel.evaluate(async ([e, s]) => {
    await window.BackendClient.login(e, s);
    return window.BackendClient.isConnected();
  }, [email, senha]);
}

/** Abre (ou reabre) o WhatsApp simulado: o content-bundle roda o DataSyncManager. */
async function abrirWhatsApp(c) {
  if (c.whatsapp) await c.whatsapp.close();
  c.whatsapp = await c.ctx.newPage();
  await c.whatsapp.route('https://web.whatsapp.com/**', (r) => r.fulfill({ contentType: 'text/html; charset=utf-8', body: paginaWhatsApp('') }));
  const antes = c.chamadas.length;
  await c.whatsapp.goto('https://web.whatsapp.com/');
  // a restauração começa pelo /status
  for (let i = 0; i < 60 && !c.chamadas.slice(antes).some((x) => x.endsWith('/sync/status')); i++) await espera(500);
  await espera(4000); // downloads da restauração
}

async function lerArmazenamento(c, chaves) {
  return c.sw.evaluate(async (k) => chrome.storage.local.get(k), chaves);
}

async function servidorTem(token, modulo, teste) {
  for (let i = 0; i < 40; i++) {
    const r = await http('GET', `${B}/api/v1/sync/${modulo}/download`, null, token);
    if (r.json && r.json.data && teste(r.json.data)) return true;
    await espera(500);
  }
  return false;
}

(async () => {
  const marca = Date.now();
  const email = `sync2-${marca}@example.com`;
  const senha = 'Cliente#Teste2026';
  const su = await http('POST', `${B}/api/v1/auth/signup`, { email, password: senha, name: 'Loja Teste', company: 'Loja Teste', plan: 'pro' });
  if (su.status >= 300) throw new Error(`signup ${su.status}: ${JSON.stringify(su.json)}`);

  const CONTATO = { phone: '5511987650001', name: `Cliente E2E ${marca}`, company: 'Padaria Sol', notes: 'Prefere PIX' };
  const TAREFA = { title: `Ligar E2E ${marca}`, contactPhone: '5511987650001', dueDate: '2026-12-20T15:00:00.000Z' };
  const MEMBRO = { name: `Membro E2E ${marca}`, phone: '5511987650002' };
  const out = { conta: email.replace(/@.*/, '@…'), etapas: {}, verificacoes: {} };
  const ok = (k, v) => { out.verificacoes[k] = !!v; };

  const A = await computador('A');
  const C = await computador('B');
  try {
    // 1. A grava pelas telas e sobe
    await abrirPainel(A);
    out.etapas.A_entra = await entrar(A, email, senha);
    await abrirWhatsApp(A);
    out.etapas.A_grava = await A.painel.evaluate(async ([ct, tf, mb]) => {
      const c = await window.CRMModule.upsertContact(ct);
      const t = await window.TasksModule.createTask(tf);
      const m = await window.teamSystem.addMember(mb.name, mb.phone);
      return { contato: c && c.id, tarefa: t && t.id, membro: m && m.id };
    }, [CONTATO, TAREFA, MEMBRO]);
    const tokenA = JSON.parse((await lerArmazenamento(A, 'whl_backend_client')).whl_backend_client).accessToken;
    ok('1_servidor_recebeu_contato', await servidorTem(tokenA, 'crm', (d) => (d.contacts || []).some((x) => x.name === CONTATO.name && x.notes === 'Prefere PIX')));
    ok('1_servidor_recebeu_tarefa', await servidorTem(tokenA, 'tasks', (d) => Array.isArray(d) && d.some((x) => x.title === TAREFA.title)));
    ok('1_servidor_recebeu_membro', await servidorTem(tokenA, 'team_simple', (d) => (d.members || []).some((x) => x.name === MEMBRO.name)));

    // 2. B entra (A sai), abre o WhatsApp → restaura → as telas mostram
    await abrirPainel(C);
    out.etapas.B_entra = await entrar(C, email, senha);
    await abrirWhatsApp(C);
    const armB = await lerArmazenamento(C, ['whl_crm_v2', 'whl_tasks_v2', 'whl_team_simple_v1']);
    ok('2_B_armazenamento_contato', (armB.whl_crm_v2?.contacts || []).some((x) => x.name === CONTATO.name && x.notes === 'Prefere PIX' && x.company === 'Padaria Sol'));
    ok('2_B_armazenamento_tarefa', (armB.whl_tasks_v2 || []).some((x) => x.title === TAREFA.title && x.dueDate === TAREFA.dueDate));
    ok('2_B_armazenamento_membro', (armB.whl_team_simple_v1?.members || []).some((x) => x.name === MEMBRO.name));
    // a tela de B, aberta ANTES da restauração (E3-10: ouve o armazenamento)
    const telaB = await C.painel.evaluate(([ct, tf, mb]) => {
      if (typeof window.renderModuleViews === 'function') window.renderModuleViews();
      const html = document.body.innerHTML;
      return {
        modulo_contato: window.CRMModule.getContacts().some((x) => x.name === ct.name),
        modulo_tarefa: window.TasksModule.getTasks().some((x) => x.title === tf.title),
        modulo_membro: window.teamSystem.getAll().some((x) => x.name === mb.name),
        html_contato: html.includes(ct.name),
        html_tarefa: html.includes(tf.title),
        html_membro: html.includes(mb.name),
      };
    }, [CONTATO, TAREFA, MEMBRO]);
    for (const [k, v] of Object.entries(telaB)) ok(`2_B_tela_${k}`, v);

    // 3. B apaga a tarefa
    out.etapas.B_apaga = await C.painel.evaluate(async (titulo) => {
      const t = window.TasksModule.getTasks().find((x) => x.title === titulo);
      if (!t) return 'tarefa não encontrada';
      await window.TasksModule.deleteTask(t.id);
      return t.id;
    }, TAREFA.title);
    const tokenB = JSON.parse((await lerArmazenamento(C, 'whl_backend_client')).whl_backend_client).accessToken;
    ok('3_servidor_sem_a_tarefa', await servidorTem(tokenB, 'tasks', (d) => Array.isArray(d) && !d.some((x) => x.title === TAREFA.title)));

    // 4. A entra de novo (B sai), reabre o WhatsApp → a exclusão chega
    await abrirPainel(A);
    out.etapas.A_entra_de_novo = await entrar(A, email, senha);
    await abrirWhatsApp(A);
    const armA = await lerArmazenamento(A, ['whl_crm_v2', 'whl_tasks_v2', 'whl_team_simple_v1']);
    ok('4_A_tarefa_apagada_nao_volta', !(armA.whl_tasks_v2 || []).some((x) => x.title === TAREFA.title));
    ok('4_A_contato_continua', (armA.whl_crm_v2?.contacts || []).some((x) => x.name === CONTATO.name && x.notes === 'Prefere PIX'));
    ok('4_A_membro_continua', (armA.whl_team_simple_v1?.members || []).some((x) => x.name === MEMBRO.name));
    const telaA = await A.painel.evaluate((tf) => !window.TasksModule.getTasks().some((x) => x.title === tf.title), TAREFA);
    ok('4_A_tela_sem_a_tarefa', telaA);
  } finally {
    out.chamadas_sync = { A: A.chamadas.length, B: C.chamadas.length };
    await A.ctx.close();
    await C.ctx.close();
  }
  const falhas = Object.entries(out.verificacoes).filter(([, v]) => !v).map(([k]) => k);
  out.resultado = falhas.length ? `FALHOU: ${falhas.join(', ')}` : `OK (${Object.keys(out.verificacoes).length} verificações)`;
  const texto = JSON.stringify(out, null, 1);
  if (SAIDA) fs.writeFileSync(SAIDA, texto + '\n');
  console.log(texto);
  process.exit(falhas.length ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(2);
});

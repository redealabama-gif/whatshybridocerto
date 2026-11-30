#!/usr/bin/env node
/**
 * Auditoria de persistência — troca de computador e isolamento de assinatura.
 *
 * Exercita o backend REAL pelas MESMAS rotas que o DataSyncManager usa
 * (POST /api/v1/sync/:module, GET /api/v1/sync/:module/download), com o mapa
 * de módulos lido do próprio data-sync-manager.js — se alguém mexer no mapa,
 * este teste acompanha.
 *
 * "Máquina A" e "máquina B" aqui são dois clientes HTTP distintos, sem nada
 * em comum além da conta: nenhum chrome.storage, nenhum IndexedDB, nenhum
 * localStorage compartilhado. É exatamente a condição que o dono descreveu —
 * mesma assinatura, computador diferente.
 *
 * Cobre:
 *   1. subir dado na máquina A e recuperá-lo na máquina B;
 *   2. alteração em A aparecer em B (convergência);
 *   3. ISOLAMENTO: a conta 2 não enxerga nada da conta 1;
 *   4. a conta 2 não sobrescreve o dado da conta 1 usando o mesmo módulo;
 *   5. logout (descartar o token local) não apaga o dado remoto.
 *
 * Uso (na raiz, com o backend no ar): node audit/harness/persistencia-duas-maquinas.js
 * Sai com código 1 se qualquer verificação falhar.
 */
'use strict';
const fs = require('fs');
const path = require('path');

const B = process.argv[2] || 'http://127.0.0.1:3000';
const EXT = path.resolve(__dirname, '../../whatshybrid-extension');

// Mapa de módulos lido do código real, não copiado à mão.
function mapaDeSync() {
  const src = fs.readFileSync(path.join(EXT, 'modules/data-sync-manager.js'), 'utf8');
  const out = [];
  const re = /(\w+):\s*\{\s*localKey:\s*'([^']+)'[\s\S]{0,200}?endpoint:\s*'([^']+)'/g;
  let m;
  while ((m = re.exec(src))) out.push({ modulo: m[1], localKey: m[2], endpoint: m[3] });
  return out;
}

async function http(metodo, url, corpo, token) {
  const r = await fetch(url, {
    method: metodo,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: corpo ? JSON.stringify(corpo) : undefined,
    signal: AbortSignal.timeout(60000),
  });
  return { status: r.status, json: await r.json().catch(() => null) };
}

async function criarConta(rotulo) {
  const email = `pers${rotulo}${Date.now()}@audit.test`;
  const senha = 'Audit#Senha2026';
  const r = await http('POST', `${B}/api/v1/auth/signup`, {
    email, password: senha, name: `Loja ${rotulo}`, company: `Loja ${rotulo}`, plan: 'pro',
  });
  if (!r.json?.accessToken) throw new Error(`signup ${rotulo} falhou (${r.status}): ` + JSON.stringify(r.json).slice(0, 200));
  return { email, senha, token: r.json.accessToken };
}

// "Entrar de novo com a mesma chave de acesso", como faria outra máquina.
async function entrarDeNovo(conta) {
  const r = await http('POST', `${B}/api/v1/auth/login`, { email: conta.email, password: conta.senha, client: 'extension' });
  if (!r.json?.accessToken) throw new Error('login falhou (' + r.status + '): ' + JSON.stringify(r.json).slice(0, 200));
  return r.json.accessToken;
}

const subir = (token, modulo, dados) =>
  http('POST', `${B}/api/v1/sync/${modulo}`, { data: dados, lastSync: 0, timestamp: Date.now() }, token);
const baixar = (token, modulo) =>
  http('GET', `${B}/api/v1/sync/${modulo}/download`, null, token);

const resultados = [];
const checar = (desc, ok, detalhe) => {
  resultados.push({ desc, ok, detalhe });
  console.log(`  ${ok ? 'OK   ' : 'FALHA'} ${desc}${detalhe ? '  [' + detalhe + ']' : ''}`);
};
const textoDe = (x) => JSON.stringify(x);

(async () => {
  const mapa = mapaDeSync();
  // Os módulos que o dono marcou como persistência OBRIGATÓRIA.
  const OBRIGATORIOS = ['crm', 'tasks', 'team', 'quick_replies', 'autopilot_config', 'autopilot_blacklist', 'labels'];
  const alvos = mapa.filter((e) => OBRIGATORIOS.includes(e.modulo));
  console.log(`mapa lido do código: ${mapa.length} módulos · testando ${alvos.length} obrigatórios\n`);

  const c1 = await criarConta('A');
  const c2 = await criarConta('B');
  console.log('duas contas de teste criadas\n');

  // ── 1. máquina A grava, máquina B recupera ───────────────────────────
  console.log('=== 1. gravar na máquina A, recuperar na máquina B ===');
  const marcas = {};
  for (const e of alvos) {
    const nomeModulo = e.endpoint.split('/').pop();
    marcas[e.modulo] = `marca-${e.modulo}-${Date.now()}`;
    const dados = [{ id: `${e.modulo}-1`, nome: marcas[e.modulo], updatedAt: Date.now() }];
    const up = await subir(c1.token, nomeModulo, dados);
    if (up.status !== 200) { checar(`${e.modulo}: subiu da máquina A`, false, `status ${up.status} ${textoDe(up.json).slice(0, 120)}`); continue; }
    checar(`${e.modulo}: subiu da máquina A`, true, `POST /sync/${nomeModulo}`);
  }

  // máquina B = token novo, obtido por login, sem nenhum estado local
  const tokenMaquinaB = await entrarDeNovo(c1);
  console.log('\n  (máquina B entrou com a mesma chave de acesso, token novo)\n');
  for (const e of alvos) {
    const nomeModulo = e.endpoint.split('/').pop();
    const dn = await baixar(tokenMaquinaB, nomeModulo);
    const bruto = textoDe(dn.json || {});
    checar(`${e.modulo}: máquina B recuperou o dado de A`, bruto.includes(marcas[e.modulo]),
      dn.status === 200 ? bruto.slice(0, 90) : `status ${dn.status}`);
  }

  // ── 2. alteração em A converge em B ──────────────────────────────────
  console.log('\n=== 2. alterar na máquina A e ver em B ===');
  {
    const nomeModulo = 'crm';
    const novo = `alterado-${Date.now()}`;
    await subir(c1.token, nomeModulo, [{ id: 'crm-1', nome: novo, updatedAt: Date.now() + 1000 }]);
    const dn = await baixar(tokenMaquinaB, nomeModulo);
    checar('alteração feita em A aparece em B', textoDe(dn.json || {}).includes(novo),
      textoDe(dn.json || {}).slice(0, 110));
  }

  // ── 3. isolamento entre assinaturas ──────────────────────────────────
  console.log('\n=== 3. isolamento: a conta 2 não vê nada da conta 1 ===');
  for (const e of alvos) {
    const nomeModulo = e.endpoint.split('/').pop();
    const dn = await baixar(c2.token, nomeModulo);
    const bruto = textoDe(dn.json || {});
    const vazou = bruto.includes(marcas[e.modulo]);
    checar(`${e.modulo}: conta 2 NÃO enxerga o dado da conta 1`, !vazou,
      vazou ? 'VAZOU: ' + bruto.slice(0, 110) : `status ${dn.status}, sem a marca da outra conta`);
  }

  // ── 4. a conta 2 não sobrescreve a conta 1 ───────────────────────────
  console.log('\n=== 4. a conta 2 grava no mesmo módulo e não destrói a conta 1 ===');
  {
    await subir(c2.token, 'crm', [{ id: 'crm-1', nome: 'dado-da-conta-2', updatedAt: Date.now() }]);
    const dn1 = await baixar(c1.token, 'crm');
    const t1 = textoDe(dn1.json || {});
    checar('conta 1 continua com o dado dela', !t1.includes('dado-da-conta-2'),
      t1.includes('dado-da-conta-2') ? 'SOBRESCREVEU: ' + t1.slice(0, 110) : t1.slice(0, 90));
    const dn2 = await baixar(c2.token, 'crm');
    checar('conta 2 vê o dado dela', textoDe(dn2.json || {}).includes('dado-da-conta-2'),
      textoDe(dn2.json || {}).slice(0, 90));
  }

  // ── 5. logout não apaga o remoto ─────────────────────────────────────
  console.log('\n=== 5. sair da extensão não apaga o dado no servidor ===');
  {
    await http('POST', `${B}/api/v1/auth/logout`, {}, c1.token).catch(() => {});
    const tokenDepois = await entrarDeNovo(c1);
    const dn = await baixar(tokenDepois, 'crm');
    checar('depois de sair e entrar de novo, o dado continua lá',
      textoDe(dn.json || {}).includes('crm-1'), textoDe(dn.json || {}).slice(0, 110));
  }

  const falhas = resultados.filter((r) => !r.ok);
  console.log(`\n${resultados.length} verificações, ${falhas.length} falha(s)`);
  if (falhas.length) falhas.forEach((f) => console.log(`  FALHA: ${f.desc} — ${f.detalhe}`));
  process.exit(falhas.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

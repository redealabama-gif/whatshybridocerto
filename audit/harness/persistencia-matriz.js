#!/usr/bin/env node
/**
 * Auditoria de persistência — quais dados da extensão sobrevivem a uma troca
 * de computador?
 *
 * chrome.storage.local NÃO atravessa máquinas. O que atravessa é o que o
 * DataSyncManager (modules/data-sync-manager.js) sobe para o backend. Este
 * script cruza as duas listas:
 *
 *   A) toda chave 'whl_*' que algum módulo GRAVA em chrome.storage.local
 *   B) as chaves cobertas pelo mapa de sincronização
 *
 * A − B = dado que existe só na máquina em que foi criado.
 *
 * Só leitura: não altera nada, não precisa de navegador.
 * Uso: node audit/harness/persistencia-matriz.js [--json saida.json]
 */
'use strict';
const fs = require('fs');
const path = require('path');

const EXT = path.resolve(__dirname, '../../whatshybrid-extension');
const PASTAS = ['modules', 'modules/advanced', 'modules/optimizations', 'content', 'utils', '.'];

// ── B: o que o sync cobre ───────────────────────────────────────────────
const SYNC_SRC = fs.readFileSync(path.join(EXT, 'modules/data-sync-manager.js'), 'utf8');
const cobertas = new Map(); // localKey -> endpoint
{
  const re = /localKey:\s*'([^']+)'[\s\S]{0,200}?endpoint:\s*'([^']+)'/g;
  let m;
  while ((m = re.exec(SYNC_SRC))) cobertas.set(m[1], m[2]);
}

// ── A: toda chave whl_* gravada em chrome.storage.local ─────────────────
function arquivosJs(dir) {
  const abs = path.join(EXT, dir);
  if (!fs.existsSync(abs)) return [];
  return fs.readdirSync(abs)
    .filter((f) => f.endsWith('.js'))
    .map((f) => path.join(dir, f));
}

const gravadas = new Map(); // chave -> Set(arquivos)
const lidas = new Map();
for (const dir of PASTAS) {
  for (const rel of arquivosJs(dir)) {
    const src = fs.readFileSync(path.join(EXT, rel), 'utf8');
    // set({ whl_x: ... })  |  set({ [CHAVE]: ... }) com CHAVE = 'whl_x'
    const reSet = /storage\.local\.set\(\s*\{\s*(?:\[?\s*)?['"`]?(whl_[a-zA-Z0-9_]+)/g;
    let m;
    while ((m = reSet.exec(src))) {
      if (!gravadas.has(m[1])) gravadas.set(m[1], new Set());
      gravadas.get(m[1]).add(rel);
    }
    const reGet = /storage\.local\.(?:get|remove)\(\s*\[?\s*['"`](whl_[a-zA-Z0-9_]+)/g;
    while ((m = reGet.exec(src))) {
      if (!lidas.has(m[1])) lidas.set(m[1], new Set());
      lidas.get(m[1]).add(rel);
    }
    // constantes do tipo  const X_KEY = 'whl_algo'
    const reConst = /=\s*['"`](whl_[a-zA-Z0-9_]+)['"`]/g;
    while ((m = reConst.exec(src))) {
      if (!gravadas.has(m[1])) gravadas.set(m[1], new Set());
      gravadas.get(m[1]).add(rel);
    }
  }
}

// ── classificação ───────────────────────────────────────────────────────
// Chaves que NÃO precisam atravessar máquina: estado de sessão, cache,
// token, flags de uma execução. Classificar isso como "perda de dado" seria
// alarme falso — o próprio dono definiu que operação temporária não precisa
// de persistência.
const EFEMERAS = [
  /token/i, /_cache/i, /^whl_session/, /^whl_backend_client$/, /_state$/,
  /^whl_active_/, /^whl_autopilot_processed$/, /queue$/i, /^whl_last_/,
  /_timestamp$/, /^whl_sync_state$/, /^whl_device_/, /^whl_onboarding/,
  /_seen$/, /_dismissed$/, /^whl_temp/, /^whl_debug/,
];
const ehEfemera = (k) => EFEMERAS.some((re) => re.test(k));

const todas = [...gravadas.keys()].sort();
const semSync = todas.filter((k) => !cobertas.has(k) && !ehEfemera(k));
const efemeras = todas.filter((k) => !cobertas.has(k) && ehEfemera(k));

console.log('=== COBERTAS PELO SYNC (atravessam máquina) ===');
[...cobertas.entries()].sort().forEach(([k, ep]) => {
  const quem = gravadas.has(k) ? [...gravadas.get(k)].slice(0, 2).join(', ') : '(nenhum módulo grava)';
  console.log(`  ${k.padEnd(34)} → ${ep.padEnd(38)} [${quem}]`);
});

console.log('\n=== GRAVADAS SÓ LOCALMENTE (perdidas ao trocar de máquina) ===');
if (!semSync.length) console.log('  (nenhuma)');
semSync.forEach((k) => {
  console.log(`  ${k.padEnd(34)} [${[...gravadas.get(k)].slice(0, 3).join(', ')}]`);
});

console.log('\n=== TRATADAS COMO EFÊMERAS (não precisam atravessar) ===');
console.log('  ' + (efemeras.join(', ') || '(nenhuma)'));

console.log(`\nresumo: ${cobertas.size} chave(s) no sync · ${semSync.length} só local · ${efemeras.length} efêmera(s)`);

const i = process.argv.indexOf('--json');
if (i > -1 && process.argv[i + 1]) {
  fs.writeFileSync(process.argv[i + 1], JSON.stringify({
    cobertas: Object.fromEntries(cobertas),
    semSync: semSync.map((k) => ({ chave: k, arquivos: [...gravadas.get(k)] })),
    efemeras,
  }, null, 2));
}

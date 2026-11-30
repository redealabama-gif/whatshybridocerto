/**
 * O mapa de sincronização tem que apontar para as chaves que os módulos
 * REALMENTE gravam.
 *
 * O DEFEITO: os módulos migraram para nomes com sufixo (whl_crm_v2,
 * whl_labels_v2, whl_quick_commands_v1, whl_recover_history_v2,
 * whl_smart_replies_v2, whl_memory_system) e o SYNC_MODULES do
 * data-sync-manager.js ficou nos nomes antigos (whl_crm_data, whl_labels,
 * whl_quick_replies, whl_recover_history, whl_smart_templates, whl_ai_memory).
 *
 * Resultado: o sync subia e baixava chave VAZIA. Nada quebrava, nada avisava,
 * e o dado só existia na máquina onde foi criado. Seis módulos assim — CRM e
 * Respostas rápidas entre eles. whl_crm_data não aparecia em nenhum outro
 * arquivo do projeto.
 *
 * Este teste é estático de propósito: a divergência é entre dois textos, e
 * pegá-la não deve depender de subir navegador nem backend.
 */
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { test } = require('../_harness');

const EXT = path.join(__dirname, '../..');
const PASTAS = ['modules', 'modules/advanced', 'modules/optimizations', 'content', 'utils', '.'];

function chavesGravadas() {
  const achadas = new Map(); // chave -> arquivos
  for (const dir of PASTAS) {
    const abs = path.join(EXT, dir);
    if (!fs.existsSync(abs)) continue;
    for (const f of fs.readdirSync(abs).filter((x) => x.endsWith('.js'))) {
      const rel = path.join(dir, f);
      if (rel.includes('data-sync-manager')) continue; // o mapa não conta como uso
      const src = fs.readFileSync(path.join(EXT, rel), 'utf8');
      for (const re of [
        /storage\.local\.set\(\s*\{\s*(?:\[?\s*)?['"`]?(whl_[a-zA-Z0-9_]+)/g,
        /=\s*['"`](whl_[a-zA-Z0-9_]+)['"`]/g,
      ]) {
        let m;
        while ((m = re.exec(src))) {
          if (!achadas.has(m[1])) achadas.set(m[1], new Set());
          achadas.get(m[1]).add(rel);
        }
      }
    }
  }
  return achadas;
}

function mapaDeSync() {
  const src = fs.readFileSync(path.join(EXT, 'modules/data-sync-manager.js'), 'utf8');
  const mapa = [];
  const re = /(\w+):\s*\{\s*localKey:\s*'([^']+)'[\s\S]{0,200}?endpoint:\s*'([^']+)'/g;
  let m;
  while ((m = re.exec(src))) mapa.push({ modulo: m[1], localKey: m[2], endpoint: m[3] });
  return mapa;
}

// Chaves que o mapa declara mas que módulo nenhum grava HOJE. Não são o
// defeito acima (nome errado de uma chave em uso): são entradas para dados
// que a versão atual não produz. Sincronizam vazio, o que é inofensivo, mas
// ficam registradas aqui para não voltarem a se misturar com as de verdade.
const SEM_PRODUTOR_CONHECIDO = new Set([
  'whl_campaigns',
  'whl_conversation_memory',
  'whl_conversation_memory_stats',
  'whl_settings',
]);

test('toda chave do mapa de sync é gravada por algum módulo', () => {
  const gravadas = chavesGravadas();
  const mapa = mapaDeSync();
  assert.ok(mapa.length >= 15, `o mapa de sync tem só ${mapa.length} entradas — parsing falhou?`);

  const orfas = mapa
    .filter((e) => !gravadas.has(e.localKey) && !SEM_PRODUTOR_CONHECIDO.has(e.localKey))
    .map((e) => `${e.modulo} → ${e.localKey}`);

  assert.deepStrictEqual(
    orfas, [],
    'o sync aponta para chave que módulo nenhum grava — esses dados NÃO atravessam ' +
    'troca de computador, e nada avisa:\n  ' + orfas.join('\n  ')
  );
});

test('os módulos obrigatórios do produto estão no mapa de sync', () => {
  const mapa = mapaDeSync();
  const porChave = new Set(mapa.map((e) => e.localKey));
  // Classificação do dono: CRM, Tarefas, IA/Autopiloto, Equipe, Respostas
  // rápidas e Configurações têm persistência OBRIGATÓRIA.
  const exigidas = {
    'CRM': 'whl_crm_v2',
    'Tarefas': 'whl_tasks_v2',
    'Equipe': 'whl_team_system_v1',
    'Respostas rápidas': 'whl_quick_commands_v1',
    'Autopiloto (configuração)': 'whl_autopilot_config',
    'Autopiloto (lista de exclusão)': 'whl_autopilot_blacklist',
    'Treino da IA (exemplos)': 'whl_few_shot_examples',
  };
  const faltando = Object.entries(exigidas)
    .filter(([, chave]) => !porChave.has(chave))
    .map(([nome, chave]) => `${nome} (${chave})`);

  assert.deepStrictEqual(
    faltando, [],
    'módulo com persistência obrigatória fora do sync — o cliente perde isso ao ' +
    'trocar de computador:\n  ' + faltando.join('\n  ')
  );
});

test('nenhuma entrada do mapa aponta para endpoint duplicado', () => {
  const mapa = mapaDeSync();
  const vistos = new Map();
  const dup = [];
  for (const e of mapa) {
    if (vistos.has(e.endpoint)) dup.push(`${e.endpoint}: ${vistos.get(e.endpoint)} e ${e.modulo}`);
    vistos.set(e.endpoint, e.modulo);
  }
  assert.deepStrictEqual(dup, [], 'dois módulos gravando no mesmo endpoint sobrescrevem um ao outro:\n  ' + dup.join('\n  '));
});

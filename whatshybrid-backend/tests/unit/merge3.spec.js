/**
 * E3-3 — as regras da junção em três vias (src/utils/merge3.js), uma a uma.
 *
 * A mesma função existe na extensão (modules/data-sync-manager.js). Este teste
 * roda as duas com os mesmos casos: se uma mudar sem a outra, falha.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const { merge3: doServidor } = require('../../src/utils/merge3');

// a cópia da extensão, tirada do arquivo real
const daExtensao = (() => {
  const src = fs.readFileSync(
    path.resolve(__dirname, '../../../whatshybrid-extension/modules/data-sync-manager.js'),
    'utf8'
  );
  const inicio = src.indexOf('  const isPlainObject =');
  const fim = src.indexOf('  const sanitizeAny =');
  const ctx = {};
  vm.runInNewContext(`${src.slice(inicio, fim)}\nthis.merge3 = merge3;`, ctx);
  return ctx.merge3;
})();

const CASOS = [
  [
    'só um lado mudou: vale a mudança',
    { a: 1, b: 2 },
    { a: 1, b: 3 },
    { a: 1, b: 2 },
    { a: 1, b: 3 },
  ],
  ['o outro lado mudou: vale a mudança dele', { a: 1 }, { a: 1 }, { a: 9 }, { a: 9 }],
  [
    'chaves diferentes mudadas dos dois lados: as duas ficam',
    { a: 1, b: 1 },
    { a: 2, b: 1 },
    { a: 1, b: 3 },
    { a: 2, b: 3 },
  ],
  ['a mesma chave dos dois lados: vale quem envia', { a: 1 }, { a: 2 }, { a: 3 }, { a: 2 }],
  [
    'apagada de um lado, intocada do outro: sai',
    { a: 1, b: 2 },
    { a: 1 },
    { a: 1, b: 2 },
    { a: 1 },
  ],
  [
    'apagada de um lado, editada do outro: a edição fica',
    { a: 1, b: 2 },
    { a: 1 },
    { a: 1, b: 5 },
    { a: 1, b: 5 },
  ],
  [
    'lista por id: adições dos dois lados ficam, exclusão sai',
    [{ id: 1 }, { id: 2 }],
    [{ id: 1 }, { id: 3 }],
    [{ id: 1 }, { id: 2 }, { id: 4 }],
    [{ id: 1 }, { id: 4 }, { id: 3 }],
  ],
  [
    'lista por id: edições em itens diferentes ficam',
    [
      { id: 1, n: 'a' },
      { id: 2, n: 'b' },
    ],
    [
      { id: 1, n: 'A' },
      { id: 2, n: 'b' },
    ],
    [
      { id: 1, n: 'a' },
      { id: 2, n: 'B' },
    ],
    [
      { id: 1, n: 'A' },
      { id: 2, n: 'B' },
    ],
  ],
  [
    'lista de valores (lista negra): exclusão sai, adição fica',
    ['x', 'y'],
    ['x'],
    ['x', 'y', 'z'],
    ['x', 'z'],
  ],
  [
    'respostas rápidas sem id: a identidade é o gatilho',
    [{ trigger: 'oi', text: 'Olá' }],
    [{ trigger: 'oi', text: 'Olá!' }],
    [
      { trigger: 'oi', text: 'Olá' },
      { trigger: 'tchau', text: 'Até' },
    ],
    [
      { trigger: 'oi', text: 'Olá!' },
      { trigger: 'tchau', text: 'Até' },
    ],
  ],
  ['sem base (1ª vez): junta sem deduzir exclusão', undefined, { a: 1 }, { b: 2 }, { b: 2, a: 1 }],
  // E3-5: sem base, quem chama passa o SERVIDOR como "meu" — vale no mesmo campo
  [
    'sem base: no mesmo campo vale o 1º lado (o servidor)',
    undefined,
    { x: 'servidor' },
    { x: 'local' },
    { x: 'servidor' },
  ],
  [
    'sem base: lista dentro de objeto (contatos do CRM) se une',
    undefined,
    { contacts: [{ id: 1 }, { id: 3 }] },
    { contacts: [{ id: 1 }, { id: 2 }] },
    { contacts: [{ id: 1 }, { id: 2 }, { id: 3 }] },
  ],
];

describe.each([
  ['servidor', doServidor],
  ['extensão', daExtensao],
])('%s', (_, merge3) => {
  test.each(CASOS)('%s', (__, base, meu, deles, esperado) => {
    expect(merge3(base, meu, deles)).toEqual(esperado);
  });
});

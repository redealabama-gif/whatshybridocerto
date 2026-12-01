'use strict';

/**
 * Junção em três vias para a sincronização entre computadores (E3-3).
 *
 *   merge3(base, meu, deles)
 *     base  — o dado como estava na última vez que os dois lados concordaram
 *     meu   — o lado que está chegando (o computador que envia)
 *     deles — o outro lado (o que o servidor já tem)
 *
 * Regras:
 *   - o que só um lado mudou, vale;
 *   - os dois mudaram coisas diferentes (itens de uma lista, chaves de um
 *     objeto): soma as duas mudanças;
 *   - um lado apagou e o outro não mexeu: sai;
 *   - um lado apagou e o outro EDITOU: a edição fica (não perder dado);
 *   - os dois mudaram o mesmo valor simples: vale "meu" (quem envia por último).
 *
 * Listas são juntadas item a item, pela identidade do item: id, key, trigger
 * (respostas rápidas), chatId, phone; valores simples pelo próprio valor; sem
 * nada disso, pelo conteúdo. `undefined` significa "não existe".
 *
 * ATENÇÃO: a mesma regra roda na extensão (whatshybrid-extension/modules/
 * data-sync-manager.js, função merge3). Mudou aqui, mude lá.
 */

const ehObjeto = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function iguais(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    return a.length === b.length && a.every((x, i) => iguais(x, b[i]));
  }
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return (
    ka.length === kb.length &&
    ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && iguais(a[k], b[k]))
  );
}

function chaveDoItem(item) {
  if (item === null || typeof item !== 'object') return `v:${JSON.stringify(item)}`;
  for (const campo of ['id', 'key', 'trigger', 'chatId', 'phone']) {
    if (item[campo] !== undefined && item[campo] !== null && item[campo] !== '')
      return `${campo}:${item[campo]}`;
  }
  return `j:${JSON.stringify(item)}`;
}

function porChave(lista) {
  const mapa = new Map();
  for (const item of lista || []) mapa.set(chaveDoItem(item), item);
  return mapa;
}

function merge3(base, meu, deles) {
  if (iguais(meu, base)) return deles;
  if (iguais(deles, base)) return meu;
  if (iguais(meu, deles)) return meu;

  // Os dois mudaram. Apagar × editar: a edição fica.
  if (meu === undefined) return deles;
  if (deles === undefined) return meu;

  if (Array.isArray(meu) && Array.isArray(deles) && (base === undefined || Array.isArray(base))) {
    const B = porChave(base);
    const M = porChave(meu);
    const D = porChave(deles);
    const ordem = [...D.keys(), ...[...M.keys()].filter((k) => !D.has(k))];
    const saida = [];
    for (const k of ordem) {
      const r = merge3(B.get(k), M.get(k), D.get(k));
      if (r !== undefined) saida.push(r);
    }
    return saida;
  }

  if (ehObjeto(meu) && ehObjeto(deles) && (base === undefined || ehObjeto(base))) {
    const b = base || {};
    const saida = {};
    for (const k of new Set([...Object.keys(deles), ...Object.keys(meu), ...Object.keys(b)])) {
      const r = merge3(b[k], meu[k], deles[k]);
      if (r !== undefined) saida[k] = r;
    }
    return saida;
  }

  // Valores simples (ou tipos diferentes) mudados dos dois lados: vale quem envia.
  return meu;
}

module.exports = { merge3, iguais, chaveDoItem };

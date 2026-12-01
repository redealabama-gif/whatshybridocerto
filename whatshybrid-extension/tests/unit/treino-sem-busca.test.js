/**
 * E4-1 — o campo de busca do Treinamento de IA sai de forma limpa e definitiva
 * (pedido do dono, 30/11: "não está cumprindo sua finalidade … quando digito,
 * o sistema acaba direcionando para a parte de exemplos"). Sem substituto.
 *
 * Confere que não sobra nada da busca — campo, elementos visuais, ouvinte,
 * funções, estilos — e que as demais ferramentas da tela continuam lá.
 */
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { test } = require('../_harness');

const ler = (f) => fs.readFileSync(path.join(__dirname, '../../training', f), 'utf8');
const HTML = ler('training.html');
const JS = ler('training.js');
const CSS = ler('training.css');

test('E4-1: a tela do Treinamento não tem mais o campo de busca', () => {
  for (const marca of ['id="searchInput"', 'search-box', 'search-icon', 'header-center', 'Buscar exemplos']) {
    assert.ok(!HTML.includes(marca), `training.html ainda tem: ${marca}`);
  }
});

test('E4-1: o código da busca saiu (ouvinte, funções, desvios das listas)', () => {
  for (const marca of ['searchInput', 'handleSearch', 'searchQuery', '_updateSearchCounts', '_renderFiltered', 'renderFilteredExamples', 'renderFilteredFaqs', 'renderFilteredProducts', '_normalizeSearch', '_searchText', '_inFilteredRender', 'search-count']) {
    assert.ok(!JS.includes(marca), `training.js ainda tem: ${marca}`);
  }
});

test('E4-1: os estilos exclusivos da busca saíram', () => {
  for (const marca of ['.search-box', '.search-count', '.header-center', '.search-icon']) {
    assert.ok(!CSS.includes(marca), `training.css ainda tem: ${marca}`);
  }
});

test('E4-1: as demais ferramentas do Treinamento continuam', () => {
  for (const marca of ['data-tab="simulation"', 'data-tab="examples"', 'data-tab="faqs"', 'data-tab="products"', 'id="btnExport"', 'id="btnSync"', 'id="connectionStatus"', 'id="btnAddExample"', 'id="btnAddFaq"', 'id="btnAddProduct"']) {
    assert.ok(HTML.includes(marca), `training.html perdeu: ${marca}`);
  }
  for (const marca of ['renderExamples()', 'renderFaqs()', 'renderProducts()', 'switchTab(', 'syncWithBackend()', 'exportData()']) {
    assert.ok(JS.includes(marca), `training.js perdeu: ${marca}`);
  }
});

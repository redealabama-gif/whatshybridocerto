/**
 * E0-F3 — Script e CSS de fora do site só com versão exata e SRI.
 *
 * As páginas públicas rodam na MESMA origem do painel, onde fica o token de
 * login (localStorage 'wh_jwt'). Um script de CDN com versão flutuante
 * ("swagger-ui-dist@5") roda o que o pacote publicar amanhã — uma versão
 * maliciosa leria o token de quem abrisse a página. Com versão exata +
 * integrity (SRI), o navegador só executa os bytes conferidos.
 *
 * Varre public/*.html e admin/*.html: todo <script src> e todo
 * <link rel="stylesheet"> com URL absoluta (http/https).
 */
const fs = require('fs');
const path = require('path');

const RAIZ = path.resolve(__dirname, '../..');
const PAGINAS = ['public', 'admin'].flatMap((d) =>
  fs
    .readdirSync(path.join(RAIZ, d))
    .filter((f) => f.endsWith('.html'))
    .map((f) => path.join(d, f))
);

// Exceções, cada uma com motivo.
const EXCECOES = {
  'https://accounts.google.com/gsi/client':
    'Login com Google: o Google não publica versão fixa nem hash do GIS (o arquivo muda sem aviso); é o script de autenticação do próprio Google.',
};

const externos = [];
for (const pagina of PAGINAS) {
  const html = fs.readFileSync(path.join(RAIZ, pagina), 'utf8');
  for (const m of html.matchAll(/<script\b[^>]*\bsrc="(https?:\/\/[^"]+)"[^>]*>/g)) {
    externos.push({ pagina, url: m[1], tag: m[0] });
  }
  for (const m of html.matchAll(/<link\b[^>]*>/g)) {
    if (!/\brel="stylesheet"/.test(m[0])) continue;
    const href = (m[0].match(/\bhref="(https?:\/\/[^"]+)"/) || [])[1];
    if (href) externos.push({ pagina, url: href, tag: m[0] });
  }
}

test('as páginas foram encontradas', () => {
  expect(PAGINAS.length).toBeGreaterThan(5);
});

const conferir = externos.filter((e) => !EXCECOES[e.url]);

test.each(conferir.map((e) => [`${e.pagina} → ${e.url}`, e]))('%s: versão exata e SRI', (_, e) => {
  if (/cdn\.jsdelivr\.net|unpkg\.com|cdnjs\.cloudflare\.com/.test(e.url)) {
    expect(e.url).toMatch(/@\d+\.\d+\.\d+\//);
  }
  expect(e.tag).toMatch(/\bintegrity="sha(256|384|512)-[A-Za-z0-9+/=]+"/);
  expect(e.tag).toMatch(/\bcrossorigin="anonymous"/);
});

test('toda exceção ainda existe (lista não acumula lixo)', () => {
  for (const url of Object.keys(EXCECOES)) {
    expect(externos.some((e) => e.url === url)).toBe(true);
  }
});

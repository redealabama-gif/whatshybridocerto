/**
 * E3-1 (E2-F1) — Excluir a conta tem de levar o dado da conta embora.
 *
 * POST /api/v1/me/delete-account anonimizava 4 tabelas (usuário, workspace,
 * contatos, conversas) das 51 que guardam dado por conta. Continuavam no
 * banco, entre outras, a memória das conversas (telefone e fatos sobre os
 * contatos), as listas de disparo, o que a extensão sincroniza, os exemplos
 * de treino — e, no disco, as mensagens apagadas do Recover e o índice de
 * busca do conhecimento. A política (privacy.html) promete anonimizar ou
 * excluir; a própria rota avisa que só guarda auditoria (12 meses) e
 * faturas (5 anos).
 *
 * Método do canário: as contas A e B ganham um marcador em toda tabela com
 * workspace_id, nas tabelas-filhas (mensagens, destinatários de campanha,
 * logs de webhook), nas ligadas pelo e-mail e em disco. A exclui a conta.
 * Exigido: o marcador de A não aparece em NENHUMA tabela do banco, fora as de
 * retenção legal; os arquivos de A somem; NADA de B muda.
 *
 * Router real, banco SQLite real (migrations), JWT real.
 */
const fs = require('fs');
const path = require('path');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const { ensureDb, buildApp, database, cleanupDb } = require('./helpers/app');
const { semearConta, tabelas } = require('./helpers/semente');

const MARCA_A = 'CANARIOA';
const MARCA_B = 'CANARIOB';
const A = { ws: 'ws-lgpd-a', user: 'user-lgpd-a', email: 'lgpd-a@example.com' };
const B = { ws: 'ws-lgpd-b', user: 'user-lgpd-b', email: 'lgpd-b@example.com' };
// Guardadas por obrigação legal (a própria rota avisa) + o registro da exclusão.
const RETENCAO_LEGAL = ['billing_invoices', 'audit_log', 'data_deletion_log'];

const RECOVER_DIR = path.resolve(__dirname, '../../data/recover');
const INDICE_DIR = path.join(process.cwd(), 'data', 'search-index');
const arquivosDe = (c) => [
  path.join(RECOVER_DIR, `recover_${c.user}_1700000000000.json`),
  path.join(INDICE_DIR, `index-${c.ws}.json`),
];

let app;
let fotoDeB;
const token = (c) =>
  jwt.sign({ userId: c.user }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });

function semear(c, marca) {
  database.run(
    `INSERT INTO users (id, email, password, name, role, status, workspace_id, phone, avatar, settings,
                        google_sub, signup_attribution)
     VALUES (?, ?, 'x', ?, 'owner', 'active', ?, ?, ?, ?, ?, ?)`,
    [
      c.user,
      c.email,
      `${marca} nome`,
      c.ws,
      `${marca} telefone`,
      `${marca} avatar`,
      JSON.stringify({ canario: marca }),
      `${marca} google`,
      JSON.stringify({ canario: marca }),
    ]
  );
  database.run(
    "INSERT INTO workspaces (id, name, owner_id, plan, subscription_status, settings) VALUES (?, ?, ?, 'pro', 'active', ?)",
    [c.ws, `${marca} empresa`, c.user, JSON.stringify({ canario: marca })]
  );
  const { ids } = semearConta(c, marca);
  // tabelas-filhas, sem workspace_id: o dado é da conta pelo pai
  database.run(
    "INSERT INTO messages (id, conversation_id, sender_type, content) VALUES (?, ?, 'contact', ?)",
    [`msg-${c.ws}`, ids.conversations, `${marca} mensagem`]
  );
  database.run('INSERT INTO campaign_recipients (campaign_id, phone, name) VALUES (?, ?, ?)', [
    ids.campaigns,
    `${marca} 5511`,
    `${marca} destinatário`,
  ]);
  database.run('INSERT INTO remarketing_disparos (campaign_id, phone, message) VALUES (?, ?, ?)', [
    ids.campaigns,
    `${marca} 5511`,
    `${marca} remarketing`,
  ]);
  database.run(
    'INSERT INTO webhook_logs (id, webhook_id, event_type, request_body) VALUES (?, ?, ?, ?)',
    [`whl-${c.ws}`, ids.webhooks, 'x', `${marca} corpo`]
  );
  // ligadas pelo e-mail / usuário
  database.run('INSERT INTO login_attempts (id, email, ip, success) VALUES (?, ?, ?, 0)', [
    `la-${c.ws}`,
    c.email,
    `${marca} ip`,
  ]);
  database.run('INSERT INTO coupon_leads (id, name, email, phone) VALUES (?, ?, ?, ?)', [
    `lead-${c.ws}`,
    `${marca} lead`,
    c.email,
    `${marca} 5511`,
  ]);
  database.run(
    "INSERT INTO email_outbox (id, to_address, subject, html, status) VALUES (?, ?, ?, ?, 'failed')",
    [`out-${c.ws}`, c.email, `${marca} assunto`, `${marca} corpo`]
  );
  database.run(
    "INSERT INTO referrals (id, referrer_user_id, referrer_workspace_id, referred_email, status) VALUES (?, ?, ?, ?, 'pending')",
    [`ref-${c.ws}`, c.user, c.ws, `${marca}-indicado@example.com`]
  );
  database.run('INSERT INTO sync_data (id, user_id, module, data) VALUES (?, ?, ?, ?)', [
    `sync-${c.ws}`,
    c.user,
    'contacts',
    JSON.stringify([{ name: `${marca} contato sincronizado` }]),
  ]);
  // disco: mensagens apagadas do Recover e índice de busca do conhecimento
  for (const arq of arquivosDe(c)) {
    fs.mkdirSync(path.dirname(arq), { recursive: true });
    fs.writeFileSync(arq, JSON.stringify({ canario: `${marca} arquivo` }));
  }
}

/** Onde o marcador aparece no banco inteiro: { tabela: nº de linhas }. */
function ondeAparece(marca) {
  const achado = {};
  for (const t of tabelas()) {
    const n = database
      .all(`SELECT * FROM "${t}"`)
      .filter((l) => JSON.stringify(l).includes(marca)).length;
    if (n) achado[t] = n;
  }
  return achado;
}

beforeAll(async () => {
  await ensureDb();
  semear(A, MARCA_A);
  semear(B, MARCA_B);
  app = buildApp({ '/api/v1/me': require('../../src/routes/me') });
  fotoDeB = ondeAparece(MARCA_B);
});

afterAll(() => {
  for (const c of [A, B]) for (const arq of arquivosDe(c)) fs.rmSync(arq, { force: true });
  cleanupDb();
});

test('antes: o marcador de A está espalhado pelo banco (a semente pegou)', () => {
  expect(Object.keys(ondeAparece(MARCA_A)).length).toBeGreaterThan(40);
});

test('A exclui a conta', async () => {
  const r = await request(app)
    .post('/api/v1/me/delete-account')
    .set('Authorization', `Bearer ${token(A)}`)
    .send({ confirmation: 'EXCLUIR_MINHA_CONTA' });
  expect(r.status).toBe(200);
});

test('nenhuma tabela guarda dado de A, fora as de retenção legal', () => {
  const sobra = ondeAparece(MARCA_A);
  for (const t of RETENCAO_LEGAL) delete sobra[t];
  expect(sobra).toEqual({});
});

test('os arquivos de A em disco (Recover e índice de busca) somem', () => {
  for (const arq of arquivosDe(A)) expect(fs.existsSync(arq)).toBe(false);
});

test('nada de B muda', () => {
  expect(ondeAparece(MARCA_B)).toEqual(fotoDeB);
  for (const arq of arquivosDe(B)) expect(fs.existsSync(arq)).toBe(true);
});

test('o token antigo de A não abre mais a conta', async () => {
  const r = await request(app)
    .get('/api/v1/me/export')
    .set('Authorization', `Bearer ${token(A)}`);
  expect([401, 403]).toContain(r.status);
});

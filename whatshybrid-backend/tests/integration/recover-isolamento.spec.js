/**
 * E2-2 — Recover: uma conta lia e sobrescrevia as mensagens apagadas de outra.
 *
 * O botão "☁️ Sincronizar" da aba Recover (sidepanel-router.js) manda ao
 * servidor TODAS as mensagens apagadas/editadas que a extensão recuperou. O
 * servidor grava em data/recover/recover_<usuário>_<data>.json. As rotas
 * exigiam login, mas usavam o userId que viesse na requisição antes do
 * usuário do token:
 *   - GET  /api/v1/recover/history?userId=<outro>  → arquivo do outro;
 *     e por PREFIXO (startsWith): ?userId=<começo do id> já bastava;
 *   - POST /api/v1/recover/sync  { userId: <outro> } → grava como o outro,
 *     e o "histórico" do outro passa a ser o que o atacante mandou.
 * A rota antiga /api/recover/* (recover-sync.js, sem cliente hoje) fazia o
 * mesmo com o armazenamento em memória, inclusive apagar (DELETE /clear).
 *
 * Routers reais, JWT real; os arquivos que o teste grava são apagados no fim.
 */
const fs = require('fs');
const path = require('path');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const { ensureDb, buildApp, database, cleanupDb } = require('./helpers/app');

const RECOVER_DIR = path.resolve(__dirname, '../../data/recover');
const A = { ws: 'ws-rec-a', user: 'rec-a-7f3e9c' };
const B = { ws: 'ws-rec-b', user: 'rec-b-41d2aa' };
const SEGREDO_A = 'CANARIOA mensagem apagada da conta A';
const INJETADO_B = 'CANARIOB mensagem forjada pela conta B';

let app;
const auth = (c) => ({
  Authorization: `Bearer ${jwt.sign({ userId: c.user }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' })}`,
});
const apagarArquivosDoTeste = () => {
  if (!fs.existsSync(RECOVER_DIR)) return;
  for (const f of fs.readdirSync(RECOVER_DIR)) {
    if (/^recover_rec-[ab]-/.test(f)) fs.unlinkSync(path.join(RECOVER_DIR, f));
  }
};

beforeAll(async () => {
  await ensureDb();
  for (const c of [A, B]) {
    database.run(
      "INSERT INTO users (id, email, password, name, role, status, workspace_id) VALUES (?, ?, ?, ?, 'owner', 'active', ?)",
      [c.user, `${c.user}@example.com`, 'x', c.user, c.ws]
    );
    database.run(
      "INSERT INTO workspaces (id, name, owner_id, plan, subscription_status) VALUES (?, ?, ?, 'pro', 'active')",
      [c.ws, c.ws, c.user]
    );
  }
  app = buildApp({
    '/api/v1/recover': require('../../src/routes/recover'),
    '/api/recover': require('../../src/routes/recover-sync'),
  });
  apagarArquivosDoTeste();
  // A sincroniza as mensagens recuperadas, como o botão da extensão faz
  const r = await request(app)
    .post('/api/v1/recover/sync')
    .set(auth(A))
    .send({
      messages: [{ id: 'm1', chatId: '5511999990000@c.us', body: SEGREDO_A }],
      timestamp: Date.now(),
    });
  expect(r.status).toBe(200);
});

afterAll(() => {
  apagarArquivosDoTeste();
  cleanupDb();
});

describe('/api/v1/recover (a rota que a extensão usa)', () => {
  test('A lê o próprio histórico (controle)', async () => {
    const r = await request(app).get('/api/v1/recover/history').set(auth(A));
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).toContain(SEGREDO_A);
  });

  test('B não lê o histórico de A passando o id de A', async () => {
    const r = await request(app).get(`/api/v1/recover/history?userId=${A.user}`).set(auth(B));
    expect(JSON.stringify(r.body)).not.toContain(SEGREDO_A);
  });

  test('B não lê o histórico de A passando só o começo do id', async () => {
    const r = await request(app).get('/api/v1/recover/history?userId=rec-a').set(auth(B));
    expect(JSON.stringify(r.body)).not.toContain(SEGREDO_A);
  });

  test('B não grava no histórico de A', async () => {
    await new Promise((r) => setTimeout(r, 5)); // nome do arquivo leva Date.now()
    await request(app)
      .post('/api/v1/recover/sync')
      .set(auth(B))
      .send({ userId: A.user, messages: [{ id: 'x1', body: INJETADO_B }], timestamp: Date.now() });
    const r = await request(app).get('/api/v1/recover/history').set(auth(A));
    const texto = JSON.stringify(r.body);
    expect(texto).toContain(SEGREDO_A);
    expect(texto).not.toContain(INJETADO_B);
  });
});

describe('/api/recover (rota antiga, em memória)', () => {
  beforeAll(async () => {
    await request(app)
      .post('/api/recover/sync')
      .set(auth(A))
      .send({ userId: A.user, messages: [{ id: 'm1', timestamp: 1, body: SEGREDO_A }] });
  });

  test('B não lê as mensagens de A', async () => {
    const r = await request(app).get(`/api/recover/messages?userId=${A.user}`).set(auth(B));
    expect(JSON.stringify(r.body)).not.toContain(SEGREDO_A);
  });

  test('B não apaga as mensagens de A', async () => {
    await request(app).delete('/api/recover/clear').set(auth(B)).send({ userId: A.user });
    const r = await request(app).get(`/api/recover/messages?userId=${A.user}`).set(auth(A));
    expect(JSON.stringify(r.body)).toContain(SEGREDO_A);
  });
});

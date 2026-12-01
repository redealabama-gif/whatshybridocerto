/**
 * E2-3 — Sessões do Autopilot (/api/v1/autopilot/sessions*) não tinham dono.
 *
 * As rotas exigiam login e plano, mas:
 *   - POST /sessions criava a sessão para o userId do CORPO;
 *   - GET /sessions/user/:userId listava as sessões de qualquer usuário;
 *   - /sessions/:sessionId/* (ler, iniciar, pausar, parar, apagar, mudar a
 *     configuração, mexer na lista negra/branca) não conferia de quem era;
 *   - POST /cleanup { maxAgeMs } limpava as sessões encerradas de TODOS.
 * Hoje nenhum cliente usa essas rotas (a extensão usa /autopilot/maturity),
 * mas elas estão montadas em produção.
 *
 * Router real, banco real, JWT real.
 */
const request = require('supertest');
const jwt = require('jsonwebtoken');

const { ensureDb, buildApp, database, cleanupDb } = require('./helpers/app');

const A = { ws: 'ws-ap-a', user: 'ap-a-1' };
const B = { ws: 'ws-ap-b', user: 'ap-b-1' };
let app;
const auth = (c) => ({
  Authorization: `Bearer ${jwt.sign({ userId: c.user }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' })}`,
});

async function criarSessaoDeA(config = {}) {
  const r = await request(app)
    .post('/api/v1/autopilot/sessions')
    .set(auth(A))
    .send({ userId: A.user, config });
  expect(r.status).toBe(200);
  return r.body.session;
}
const sessaoComoA = (id) => request(app).get(`/api/v1/autopilot/sessions/${id}`).set(auth(A));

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
  app = buildApp({ '/api/v1/autopilot': require('../../src/routes/autopilot') });
});
afterAll(() => cleanupDb());

test('A lê a própria sessão (controle)', async () => {
  const s = await criarSessaoDeA();
  const r = await sessaoComoA(s.id);
  expect(r.status).toBe(200);
  expect(r.body.session.id).toBe(s.id);
});

test('B não lê a sessão de A', async () => {
  const s = await criarSessaoDeA({ nota: 'config de A' });
  const r = await request(app).get(`/api/v1/autopilot/sessions/${s.id}`).set(auth(B));
  expect(r.status).toBe(404);
  expect(JSON.stringify(r.body)).not.toContain('config de A');
});

test('B não lista as sessões de A', async () => {
  const s = await criarSessaoDeA();
  const r = await request(app).get(`/api/v1/autopilot/sessions/user/${A.user}`).set(auth(B));
  expect(JSON.stringify(r.body)).not.toContain(s.id);
});

test('B não inicia nem apaga a sessão de A', async () => {
  const s = await criarSessaoDeA();
  await request(app).post(`/api/v1/autopilot/sessions/${s.id}/start`).set(auth(B));
  expect((await sessaoComoA(s.id)).body.session.status).toBe(s.status);
  await request(app).delete(`/api/v1/autopilot/sessions/${s.id}`).set(auth(B));
  expect((await sessaoComoA(s.id)).status).toBe(200);
});

test('B não mexe na lista negra da sessão de A', async () => {
  const s = await criarSessaoDeA();
  await request(app)
    .post(`/api/v1/autopilot/sessions/${s.id}/blacklist`)
    .set(auth(B))
    .send({ chatId: '5500000000000@c.us' });
  expect((await sessaoComoA(s.id)).body.session.blacklist).toEqual([]);
});

test('B não cria sessão em nome de A', async () => {
  await request(app).post('/api/v1/autopilot/sessions').set(auth(B)).send({ userId: A.user });
  const deA = await request(app).get(`/api/v1/autopilot/sessions/user/${A.user}`).set(auth(A));
  const deB = await request(app).get(`/api/v1/autopilot/sessions/user/${B.user}`).set(auth(B));
  expect(deA.body.sessions.every((x) => x.userId === A.user)).toBe(true);
  expect(deB.body.sessions.length).toBe(1);
});

test('B não limpa as sessões encerradas de A', async () => {
  const s = await criarSessaoDeA();
  await request(app).post(`/api/v1/autopilot/sessions/${s.id}/start`).set(auth(A));
  await request(app).post(`/api/v1/autopilot/sessions/${s.id}/stop`).set(auth(A));
  await new Promise((r) => setTimeout(r, 5));
  await request(app).post('/api/v1/autopilot/cleanup').set(auth(B)).send({ maxAgeMs: 0 });
  expect((await sessaoComoA(s.id)).status).toBe(200);
});

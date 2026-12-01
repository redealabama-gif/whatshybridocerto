/**
 * E2-4 — As 111 rotas do SmartBot tinham estado ÚNICO para todas as contas.
 *
 * /api/v1/smartbot (13 rotas), /api/v1/smartbot-extended (35) e
 * /api/v1/smartbot-ai-plus (63) exigiam só login. Os serviços por trás guardam
 * contexto, sessões, intenções, filas de atendimento, avaliações e limites num
 * único objeto em memória, sem conta nenhuma:
 *   - o que uma conta grava, as outras leem (e sobrescrevem);
 *   - POST /smartbot/reset { confirm: "RESET_ALL_DATA" } apaga tudo de todos;
 *   - várias rotas chamam o LLM (o próprio arquivo avisa: "custos por request")
 *     sem conferir plano nem debitar resposta.
 * Nenhum cliente usa essas rotas (nem a extensão nem o site). A correção as
 * deixa só para o admin do serviço; se um dia a extensão precisar delas, cada
 * rota precisa ganhar dono antes de abrir.
 *
 * Routers reais, JWT real.
 */
const request = require('supertest');
const jwt = require('jsonwebtoken');

const { ensureDb, buildApp, database, cleanupDb } = require('./helpers/app');

const A = { ws: 'ws-sb-a', user: 'sb-a-1', role: 'owner' };
const B = { ws: 'ws-sb-b', user: 'sb-b-1', role: 'owner' };
const ADMIN = { ws: 'ws-sb-adm', user: 'sb-adm-1', role: 'admin' };
let app;
const auth = (c) => ({
  Authorization: `Bearer ${jwt.sign({ userId: c.user }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' })}`,
});

// Os gerenciadores do SmartBot ligam setInterval sem unref (cache, contexto,
// sessão): com o relógio real o Jest não encerraria. Só o setInterval é falso.
const SO_INTERVALOS = [
  'Date',
  'hrtime',
  'nextTick',
  'performance',
  'queueMicrotask',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'requestIdleCallback',
  'cancelIdleCallback',
  'setImmediate',
  'clearImmediate',
  'setTimeout',
  'clearTimeout',
];

beforeAll(async () => {
  jest.useFakeTimers({ doNotFake: SO_INTERVALOS });
  await ensureDb();
  for (const c of [A, B, ADMIN]) {
    database.run(
      "INSERT INTO users (id, email, password, name, role, status, workspace_id) VALUES (?, ?, ?, ?, ?, 'active', ?)",
      [c.user, `${c.user}@example.com`, 'x', c.user, c.role, c.ws]
    );
    database.run(
      "INSERT INTO workspaces (id, name, owner_id, plan, subscription_status) VALUES (?, ?, ?, 'pro', 'active')",
      [c.ws, c.ws, c.user]
    );
  }
  app = buildApp({
    '/api/v1/smartbot': require('../../src/routes/smartbot'),
    '/api/v1/smartbot-extended': require('../../src/routes/smartbot-extended'),
    '/api/v1/smartbot-ai-plus': require('../../src/routes/smartbot-ai-plus'),
  });
});
afterAll(() => {
  jest.useRealTimers();
  cleanupDb();
});

test('o que B grava no SmartBot não aparece para A', async () => {
  await request(app)
    .post('/api/v1/smartbot-extended/context/set')
    .set(auth(B))
    .send({ contextId: '5511999990000@c.us', key: 'nota', value: 'CANARIOB gravado por B' });
  const r = await request(app)
    .get('/api/v1/smartbot-extended/context/5511999990000@c.us')
    .set(auth(A));
  expect(JSON.stringify(r.body)).not.toContain('CANARIOB');
});

test('cliente não apaga os dados do SmartBot de todos', async () => {
  const r = await request(app)
    .post('/api/v1/smartbot/reset')
    .set(auth(B))
    .send({ confirm: 'RESET_ALL_DATA' });
  expect(r.status).toBe(403);
});

test.each([
  ['GET', '/api/v1/smartbot-extended/stats'],
  ['GET', '/api/v1/smartbot-extended/export'],
  ['POST', '/api/v1/smartbot-extended/ratelimit/configure'],
  ['GET', '/api/v1/smartbot-ai-plus/stats'],
])('cliente recebe 403 em %s %s', async (metodo, url) => {
  const r = await request(app)[metodo.toLowerCase()](url).set(auth(A)).send({});
  expect(r.status).toBe(403);
});

test('o admin do serviço continua com acesso (controle)', async () => {
  const r = await request(app).get('/api/v1/smartbot-extended/stats').set(auth(ADMIN));
  expect(r.status).toBe(200);
});

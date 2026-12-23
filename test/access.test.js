// Who may spend an agent's money, and what a browser page from elsewhere can reach.
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import test from 'node:test';
import { StrKey } from '@stellar/stellar-sdk';
import { Agent } from '../src/agent.js';
import { startDashboard } from '../src/dashboard.js';

const contract = StrKey.encodeContract(Buffer.alloc(32, 1));
const token = StrKey.encodeContract(Buffer.alloc(32, 2));

test('control routes need the operator token and refuse browsers', async () => {
  const agent = new Agent({ name: 'a', contract, token, port: 1, service: 'search', controlToken: 'secret' });
  const post = (headers) => agent.route({ method: 'POST', path: '/control/withdraw', body: {}, headers });
  for (const headers of [{}, { 'x-control-token': 'guess' }, { 'x-control-token': 'secret', origin: 'http://evil.example' }]) {
    await assert.rejects(post(headers), (e) => e.status === 403);
  }
});

// fetch() does not let a caller set Host, so use node:http.
const status = (port, method, path, headers) => new Promise((resolve, reject) => {
  httpRequest({ host: '127.0.0.1', port, method, path, headers }, (res) => {
    res.resume();
    resolve(res.statusCode);
  }).on('error', reject).end();
});

test('the dashboard refuses other host names, other origins and paths outside the page', async (t) => {
  const port = 4191;
  const server = await startDashboard({ port, contract, token, agents: ['http://127.0.0.1:1'], controlToken: 'x', fromLedger: 1 });
  t.after(() => server.close());
  const host = `127.0.0.1:${port}`;
  assert.equal(await status(port, 'GET', '/api/state', { host: 'rebound.example' }), 403);
  assert.equal(await status(port, 'POST', '/api/agent/0/run', { host }), 403);
  assert.equal(await status(port, 'POST', '/api/agent/0/run', { host, origin: 'http://evil.example' }), 403);
  assert.equal(await status(port, 'GET', '/%2e%2e/package.json', { host }), 404);
});

test('an agent does not buy from a peer whose lock it is unlocking', async () => {
  const agent = new Agent({ name: 'a', contract, token, port: 1, service: 'search', controlToken: 'x' });
  const bought = [];
  Object.assign(agent, {
    id: 0,
    discover: async () => [{ id: 1 }, { id: 2 }],
    line: async (payer, payee) => ({ unlockAt: payee === 1 ? 500 : 0 }),
    buy: async (peer) => bought.push(peer.id),
    save: () => {},
  });
  assert.deepEqual(await agent.run(2), { calls: 2 });
  assert.deepEqual(bought, [2, 2]);
});

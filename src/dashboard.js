// The dashboard server: static page plus one JSON view assembled from the chain and the agents'
// public routes. It holds no key. Its buttons are forwarded to an agent with the operator token.
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as chain from './chain.js';
import { HttpError, request, serve } from './http.js';
import { buildBatch, pairKey, preview } from './plan.js';
import { decodeReceipt } from './receipt.js';

const DIST = fileURLToPath(new URL('../web/dist', import.meta.url));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const ACTIONS = ['fund', 'run', 'settle', 'unlock', 'release', 'withdraw'];

function cached(ms, load) {
  let at = 0;
  let value;
  return () => {
    if (Date.now() - at > ms) {
      at = Date.now();
      value = load().catch((error) => {
        at = 0;
        throw error;
      });
    }
    return value;
  };
}

async function agentView(url) {
  try {
    const [status, receipts] = await Promise.all([
      request(`${url}/status`, { timeout: 5_000 }),
      request(`${url}/receipts`, { timeout: 5_000 }),
    ]);
    return { url, status, records: receipts.records };
  } catch (error) {
    return { url, status: null, records: [], error: error.message };
  }
}

/** Adds to each line what its newest receipt says is owed and not yet settled. */
function withOwed(lines, records) {
  const newest = new Map();
  for (const r of records) {
    const key = pairKey(r.payer, r.payee);
    if (!newest.has(key) || newest.get(key).seq < r.seq) newest.set(key, r);
  }
  return lines.map((l) => {
    const r = newest.get(pairKey(l.payer, l.payee));
    const fresh = r && r.seq > l.settledSeq;
    return { ...l, owed: fresh ? r.total - l.settledTotal : 0n, unsettledCalls: fresh ? r.seq - l.settledSeq : 0 };
  });
}

/** What would move if everything the agents hold were settled now. */
function pending(state, records) {
  const lines = new Map(state.lines.map((l) => [pairKey(l.payer, l.payee), l]));
  const batch = buildBatch(records, lines);
  const { calls, gross, positions, transfers } = preview(batch, lines);
  return { calls, gross, transfers, positions: Object.fromEntries(positions) };
}

export async function startDashboard({ port, contract, token, agents, controlToken, fromLedger }) {
  const readChain = cached(3_000, () => chain.readState(contract, token));
  const readEvents = cached(6_000, () => chain.settlements(contract, fromLedger));

  async function state() {
    const [onChain, events, views] = await Promise.all([readChain(), readEvents(), Promise.all(agents.map(agentView))]);
    const records = views.flatMap((v) => v.records).map((hex) => decodeReceipt(Buffer.from(hex, 'hex')));
    return {
      contract,
      token,
      ledger: onChain.ledger,
      explorer: chain.EXPLORER,
      members: onChain.members,
      lines: withOwed(onChain.lines, records),
      settlements: events,
      agents: views.map(({ records, ...view }) => view),
      pending: pending(onChain, records),
    };
  }

  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  return serve(port, async ({ method, path, body, headers }) => {
    // Refusing other Host names stops a web page from reaching this server by DNS rebinding.
    if (!hosts.includes(headers.host)) throw new HttpError(403, 'open this page on 127.0.0.1');
    if (method === 'GET' && path === '/api/state') return state();
    if (method === 'POST' && path.startsWith('/api/agent/')) {
      if (!hosts.some((h) => headers.origin === `http://${h}`)) throw new HttpError(403, 'cross-site request');
      const [index, action] = path.slice('/api/agent/'.length).split('/');
      if (!agents[index] || !ACTIONS.includes(action)) throw new HttpError(404, 'not found');
      return request(`${agents[index]}/control/${action}`, {
        method: 'POST', body, headers: { 'x-control-token': controlToken },
      });
    }
    if (method !== 'GET') throw new HttpError(404, 'not found');
    const file = normalize(join(DIST, path === '/' ? 'index.html' : path));
    if (!file.startsWith(DIST)) throw new HttpError(404, 'not found');
    const data = await readFile(file).catch(() => {
      throw new HttpError(404, 'not found');
    });
    return { file: { type: TYPES[extname(file)] ?? 'application/octet-stream', data } };
  });
}

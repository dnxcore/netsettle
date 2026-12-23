// The receipt format, the call protocol and the batch planning, with no network.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Keypair } from '@stellar/stellar-sdk';
import { Payee, Payer } from '../src/peer.js';
import { MAX_RECEIPTS, buildBatch, pairKey, preview } from '../src/plan.js';
import { callDigest, context, decodeReceipt, signReceipt, verifyReceipt } from '../src/receipt.js';
import { SERVICES, sampleInput } from '../src/services.js';

const vector = JSON.parse(readFileSync(new URL('./vector.json', import.meta.url)));
const ctx = context(vector.network, vector.contract, vector.token);
const terms = () => ({
  ...vector.terms, total: BigInt(vector.terms.total), digest: callDigest(vector.request, vector.response),
});
const signer = () => Keypair.fromRawEd25519Seed(Buffer.from(vector.seed, 'hex'));

test('encodes the receipt the contract tests verify', () => {
  assert.equal(ctx.toString('hex'), vector.context);
  const record = signReceipt(ctx, signer(), terms());
  assert.equal(record.toString('hex'), vector.record);
  assert.ok(verifyReceipt(ctx, signer().rawPublicKey(), record));
  const decoded = decodeReceipt(record);
  assert.deepEqual([decoded.payer, decoded.payee, decoded.seq, decoded.total], [1, 0, 7, 49_000n]);
});

test('a changed amount fails verification', () => {
  const record = Buffer.from(vector.record, 'hex');
  record[15] += 1;
  assert.equal(verifyReceipt(ctx, signer().rawPublicKey(), record), false);
});

/** A payer (member 0) and a payee (member 1) wired together without a network. */
function pair({ locked = 1_000_000n, unlockAt = 0 } = {}) {
  const keys = [Keypair.random(), Keypair.random()];
  const line = { locked, settledSeq: 0, settledTotal: 0n, unlockAt };
  const payee = new Payee({
    ctx, id: 1, service: SERVICES.search, keyOf: async (id) => keys[id], credit: async () => line,
  });
  const payer = new Payer({ ctx, id: 0, keypair: keys[0] });
  const send = (path, body) => (path === '/call' ? payee.call(body) : payee.receipt(body));
  const buy = (n, over = send) => payer.call({
    payee: 1, price: SERVICES.search.price, service: 'search', input: sampleInput('search', n), send: over,
  });
  return { keys, line, payee, payer, send, buy };
}

test('every call returns a real result and leaves a receipt with a running total', async () => {
  const { payee, buy, keys } = pair();
  const first = await buy(1);
  const second = await buy(2);
  assert.ok(first.response.length > 0 && first.response[0].text.length > 0);
  assert.deepEqual([first.seq, first.total, second.seq, second.total], [1, 7_000n, 2, 14_000n]);
  assert.equal(payee.held.get(0).length, 2);
  assert.ok(verifyReceipt(ctx, keys[0].rawPublicKey(), payee.held.get(0)[1].record));
});

test('the payee stops at the locked amount', async () => {
  const { buy } = pair({ locked: 14_000n });
  await buy(1);
  await buy(2);
  await assert.rejects(buy(3), (e) => e.status === 402 && e.detail.needed === 7_000n);
});

test('the payee stops once the payer asks to unlock', async () => {
  const { buy } = pair({ unlockAt: 100 });
  await assert.rejects(buy(1), (e) => e.status === 402 && e.detail.reason === 'unlocking');
});

test('a payer that does not sign gets one call and no more', async () => {
  const { buy, send } = pair();
  await assert.rejects(buy(1, (path, body) => (path === '/call' ? send(path, body) : Promise.reject(new Error('walked away')))));
  await assert.rejects(buy(2), /sign the previous receipt first/);
});

test('two calls at once cannot both get past an unsigned receipt', async () => {
  const { buy } = pair();
  const results = await Promise.allSettled([buy(1), buy(2)]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
});

test('the payer refuses to sign for more than the price', async () => {
  const { buy, send, payee } = pair();
  const greedy = async (path, body) => {
    const answer = await send(path, body);
    return path === '/call' ? { ...answer, total: answer.total + 1n } : answer;
  };
  await assert.rejects(buy(1, greedy), /refusing to sign/);
  assert.equal(payee.held.size, 0);
});

test('another member cannot call in a payer’s name, and a request cannot be reused', async () => {
  const { payee, buy, send } = pair();
  let sent;
  await buy(1, (path, body) => {
    if (path === '/call') sent = body;
    return send(path, body);
  });
  await assert.rejects(payee.call(sent), /already used/);
  await assert.rejects(payee.call({ ...sent, payer: 1 }), (e) => e.status === 401);
});

const receipt = (payer, payee, seq, total) => decodeReceipt(signReceipt(ctx, Keypair.random(),
  { payer, payee, seq, total: BigInt(total), digest: Buffer.alloc(32) }));
const open = (entries) => new Map(entries.map(([p, q, locked, settledSeq = 0, settledTotal = 0]) => [
  pairKey(p, q), { locked: BigInt(locked), settledSeq, settledTotal: BigInt(settledTotal) }]));

test('a batch keeps only what the contract will accept', () => {
  const lines = open([[0, 1, 100, 2, 20], [1, 0, 100]]);
  const records = [
    receipt(0, 1, 2, 20), // already settled
    receipt(0, 1, 3, 30), receipt(0, 1, 4, 40),
    receipt(0, 1, 5, 500), // beyond the lock
    receipt(1, 0, 1, 15),
    receipt(2, 0, 1, 1), // no such line
  ];
  assert.deepEqual(buildBatch(records, lines, { mode: 'all' }).map((r) => r.seq), [3, 4, 1]);
  assert.deepEqual(buildBatch(records, lines).map((r) => r.seq), [4, 1]);
  assert.deepEqual(buildBatch(records, lines, { isValid: (r) => r.payer === 1 }).map((r) => r.seq), [1]);
});

test('a batch of every receipt is trimmed to the contract limit, keeping the newest', () => {
  const records = [];
  for (let seq = 1; seq <= MAX_RECEIPTS; seq += 1) records.push(receipt(0, 1, seq, seq), receipt(1, 0, seq, seq));
  const batch = buildBatch(records, open([[0, 1, 10_000], [1, 0, 10_000]]), { mode: 'all' });
  assert.equal(batch.length, MAX_RECEIPTS);
  assert.equal(batch.filter((r) => r.seq === MAX_RECEIPTS).length, 2);
});

test('three hundred calls between three agents net to two transfers', () => {
  const price = [7_000, 4_000, 2_000];
  const records = [];
  const lines = [];
  for (let payer = 0; payer < 3; payer += 1) {
    for (let payee = 0; payee < 3; payee += 1) {
      if (payer === payee) continue;
      records.push(receipt(payer, payee, 50, 50 * price[payee]));
      lines.push([payer, payee, 400_000]);
    }
  }
  const map = open(lines);
  const { calls, gross, transfers } = preview(buildBatch(records, map), map);
  assert.deepEqual([calls, gross], [300, 1_300_000n]);
  assert.deepEqual(transfers, [
    { from: 1, to: 0, amount: 50_000n }, { from: 2, to: 0, amount: 350_000n },
  ]);
});

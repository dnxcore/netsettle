// Deciding what goes into a settlement, and what it will do. Pure functions, no network.
import { byPairThenSeq } from './receipt.js';

export const MAX_RECEIPTS = 400;
export const MAX_BATCH_PAIRS = 64;
export const MAX_BATCH_MEMBERS = 32;

export const pairKey = (payer, payee) => `${payer}>${payee}`;

/**
 * Picks the receipts the contract will accept from `receipts`, which may come from anyone.
 * `lines` maps pairKey to the chain's {locked, settledSeq, settledTotal}. A receipt is left out if
 * it is already settled, fails `isValid`, or claims more than is locked. `mode` is 'latest' (one
 * receipt per pair) or 'all' (every unsettled receipt, newest kept when there are too many).
 */
export function buildBatch(receipts, lines, { mode = 'latest', isValid = () => true } = {}) {
  const pairs = new Map();
  const seen = new Set();
  for (const receipt of [...receipts].sort(byPairThenSeq)) {
    const key = pairKey(receipt.payer, receipt.payee);
    const line = lines.get(key);
    if (!line || receipt.payer === receipt.payee) continue;
    const run = pairs.get(key) ?? [];
    const last = run.at(-1) ?? { seq: line.settledSeq, total: line.settledTotal };
    if (receipt.seq <= last.seq || receipt.total <= last.total) continue;
    if (receipt.total - line.settledTotal > line.locked) continue;
    if (seen.has(receipt.record.toString('hex')) || !isValid(receipt)) continue;
    seen.add(receipt.record.toString('hex'));
    run.push(receipt);
    pairs.set(key, run);
  }

  // Stay within the contract's limits; whatever is left out stays valid for the next batch.
  const members = new Set();
  const chosen = [];
  for (const run of pairs.values()) {
    const [{ payer, payee }] = run;
    const added = new Set([...members, payer, payee]);
    if (chosen.length === MAX_BATCH_PAIRS || added.size > MAX_BATCH_MEMBERS) continue;
    members.add(payer).add(payee);
    chosen.push(mode === 'latest' ? [run.at(-1)] : run);
  }

  // Older receipts are redundant, so drop them, longest run first, until the batch fits.
  let size = chosen.reduce((n, run) => n + run.length, 0);
  while (size > MAX_RECEIPTS) {
    chosen.reduce((a, b) => (b.length > a.length ? b : a)).shift();
    size -= 1;
  }
  return chosen.flat();
}

/** Who would pay whom if `receipts` (a batch from buildBatch) were settled now. */
export function preview(receipts, lines) {
  const newest = new Map();
  for (const r of receipts) newest.set(pairKey(r.payer, r.payee), r);
  const positions = new Map();
  let gross = 0n;
  let calls = 0;
  for (const [key, r] of newest) {
    const line = lines.get(key);
    const owed = r.total - line.settledTotal;
    gross += owed;
    calls += r.seq - line.settledSeq;
    positions.set(r.payer, (positions.get(r.payer) ?? 0n) - owed);
    positions.set(r.payee, (positions.get(r.payee) ?? 0n) + owed);
  }
  return { calls, gross, positions, transfers: netTransfers(positions, newest.values()) };
}

// The same greedy matching as contracts/netsettle/src/netting.rs, over members in the order the
// contract first meets them: the batch order, payer before payee.
function netTransfers(positions, ordered) {
  const order = [];
  for (const r of [...ordered].sort(byPairThenSeq)) {
    for (const id of [r.payer, r.payee]) if (!order.includes(id)) order.push(id);
  }
  const left = order.map((id) => ({ id, amount: positions.get(id) }));
  const transfers = [];
  for (;;) {
    const from = left.find((p) => p.amount < 0n);
    const to = left.find((p) => p.amount > 0n);
    if (!from || !to) return transfers;
    const amount = -from.amount < to.amount ? -from.amount : to.amount;
    from.amount += amount;
    to.amount -= amount;
    transfers.push({ from: from.id, to: to.id, amount });
  }
}

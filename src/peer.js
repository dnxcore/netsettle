// The call protocol between two agents, without any network or chain access, so that it can be
// tested on its own.
//
// 1. The payer signs a request and sends it.
// 2. The payee checks the payer's lock covers the price, serves, and states the receipt terms.
// 3. The payer checks the terms against what it sent and got back, then signs the receipt.
// A payee serves at most one call per payer before it holds the signature, so that is all a payer
// can walk away with.
import { randomBytes } from 'node:crypto';
import { hash } from '@stellar/stellar-sdk';
import { HttpError } from './http.js';
import { callDigest, decodeReceipt, signReceipt, verifyReceipt } from './receipt.js';

function requestMessage(ctx, payee, nonce, request) {
  const id = Buffer.alloc(2);
  id.writeUInt16BE(payee);
  return hash(Buffer.concat([
    Buffer.from('NETSETTLE:v2:request\0'), ctx, id, Buffer.from(nonce, 'hex'), Buffer.from(request),
  ]));
}

/** The selling side. `credit(payer)` returns the chain line {locked, settledSeq, settledTotal, unlockAt}. */
export class Payee {
  constructor({ ctx, id, service, keyOf, credit, held = new Map(), onReceipt = () => {} }) {
    Object.assign(this, { ctx, id, service, keyOf, credit, held, onReceipt });
    this.pending = new Map();
    this.nonces = new Set();
  }

  async call({ payer, request, nonce, signature }) {
    if (!Number.isInteger(payer) || typeof request !== 'string' || !/^[0-9a-f]{32}$/.test(nonce ?? '')) {
      throw new HttpError(400, 'malformed call');
    }
    const key = await this.keyOf(payer);
    const message = requestMessage(this.ctx, this.id, nonce, request);
    if (!key || !key.verify(message, Buffer.from(signature ?? '', 'hex'))) {
      throw new HttpError(401, 'the request is not signed by that member');
    }
    if (this.nonces.has(nonce)) throw new HttpError(409, 'request already used');
    if (this.pending.has(payer)) throw new HttpError(409, 'sign the previous receipt first');
    // Claim the payer before the first await, so two calls cannot both pass the checks.
    this.pending.set(payer, null);
    this.nonces.add(nonce);
    try {
      const price = this.service.price;
      const line = await this.credit(payer, price);
      const last = this.last(payer, line);
      if (line.unlockAt !== 0) throw new HttpError(402, 'the lock is being withdrawn', { reason: 'unlocking' });
      const needed = last.total - line.settledTotal + price - line.locked;
      if (needed > 0n) throw new HttpError(402, 'not enough locked', { reason: 'credit', needed });
      const response = JSON.stringify(this.service.run(JSON.parse(request).input));
      const terms = { payer, payee: this.id, seq: last.seq + 1, total: last.total + price };
      this.pending.set(payer, { ...terms, digest: callDigest(request, response) });
      return { response, seq: terms.seq, total: terms.total };
    } catch (error) {
      this.pending.delete(payer);
      throw error;
    }
  }

  /** The newest total this payee can rely on: its own receipt, or what the chain already paid. */
  last(payer, line) {
    const newest = this.held.get(payer)?.at(-1);
    if (newest && newest.seq > line.settledSeq) return newest;
    return { seq: line.settledSeq, total: line.settledTotal };
  }

  async receipt({ payer, record }) {
    const expected = this.pending.get(payer);
    if (!expected) throw new HttpError(409, 'no call is waiting for a receipt');
    const receipt = decodeReceipt(Buffer.from(record ?? '', 'hex'));
    const matches = receipt.payer === payer && receipt.payee === this.id && receipt.seq === expected.seq
      && receipt.total === expected.total && receipt.digest.equals(expected.digest);
    const key = await this.keyOf(payer);
    if (!matches || !verifyReceipt(this.ctx, key.rawPublicKey(), receipt.record)) {
      throw new HttpError(400, 'the receipt does not match the call, or its signature is wrong');
    }
    this.pending.delete(payer);
    this.held.set(payer, [...(this.held.get(payer) ?? []), receipt]);
    this.onReceipt(receipt);
    return { accepted: receipt.seq };
  }

  /** Forgets receipts the chain has settled. */
  prune(payer, settledSeq) {
    const left = (this.held.get(payer) ?? []).filter((r) => r.seq > settledSeq);
    if (left.length) this.held.set(payer, left);
    else this.held.delete(payer);
  }
}

/** The buying side. `paid` maps payee id to the {seq, total} of the last receipt signed. */
export class Payer {
  constructor({ ctx, id, keypair, paid = new Map() }) {
    Object.assign(this, { ctx, id, keypair, paid });
  }

  /** Pays for one call. `send(path, body)` talks to the payee. */
  async call({ payee, price, service, input, send }) {
    const request = JSON.stringify({ service, input });
    const nonce = randomBytes(16).toString('hex');
    const signature = Buffer.from(this.keypair.sign(requestMessage(this.ctx, payee, nonce, request))).toString('hex');
    const answer = await send('/call', { payer: this.id, request, nonce, signature });

    const last = this.paid.get(payee) ?? { seq: 0, total: 0n };
    const total = BigInt(answer.total);
    // Never sign for more than the advertised price on top of what was signed before. A payee that
    // lost state may be behind; one that asks for more is refused.
    if (!Number.isInteger(answer.seq) || answer.seq <= last.seq || total !== last.total + price) {
      throw new Error(`payee asked for seq ${answer.seq}, total ${total}; refusing to sign`);
    }
    const terms = { payer: this.id, payee, seq: answer.seq, total, digest: callDigest(request, answer.response) };
    const record = signReceipt(this.ctx, this.keypair, terms);
    // Remember before sending: a signature that leaves this process may be settled.
    this.paid.set(payee, { seq: terms.seq, total });
    await send('/receipt', { payer: this.id, record: record.toString('hex') });
    return { response: JSON.parse(answer.response), seq: terms.seq, total, record };
  }
}

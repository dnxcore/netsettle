// One agent: its own keys, its own wallet, one service to sell and an HTTP server. It buys from its
// peers, sells to them, and can settle. Nothing here ever sees another agent's secret key.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Keypair } from '@stellar/stellar-sdk';
import * as chain from './chain.js';
import { HttpError, request, serve } from './http.js';
import { Payee, Payer } from './peer.js';
import { buildBatch, pairKey, preview } from './plan.js';
import { context, decodeReceipt, receiptKey, verifyReceipt } from './receipt.js';
import { SERVICES, sampleInput } from './services.js';

/** Collateral locked per peer at the start, and added whenever it runs out (stroops). */
export const LOCK_STEP = 400_000n;
const CREDIT_TTL = 5_000;

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs tasks one at a time: a wallet's transactions share one sequence number. */
function queue() {
  let tail = Promise.resolve();
  return (task) => {
    const next = tail.then(task);
    tail = next.catch(() => {});
    return next;
  };
}

export class Agent {
  constructor({ name, dir, port, contract, token, service, peers = [], controlToken }) {
    Object.assign(this, { name, dir, port, contract, token, service, peerUrls: peers, controlToken });
    this.url = `http://127.0.0.1:${port}`;
    this.ctx = context(chain.NETWORK, contract, token);
    this.tx = queue();
    this.keyCache = new Map();
    this.creditCache = new Map();
    this.peers = new Map();
    this.log = [];
    this.made = { calls: 0, spent: 0n };
    this.served = { calls: 0, earned: 0n };
    this.recent = [];
    this.settlements = [];
  }

  /* ---- keys and state on disk ---- */

  loadKeys() {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = join(this.dir, 'keys.json');
    if (!existsSync(file)) {
      const fresh = { wallet: Keypair.random().secret(), receipt: Keypair.random().secret() };
      writeFileSync(file, JSON.stringify(fresh), { mode: 0o600 });
    }
    const secrets = JSON.parse(readFileSync(file, 'utf8'));
    this.wallet = Keypair.fromSecret(secrets.wallet);
    this.receiptKey = Keypair.fromSecret(secrets.receipt);
  }

  loadState() {
    const file = join(this.dir, `state-${this.contract}.json`);
    const saved = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { paid: [], held: [] };
    this.stateFile = file;
    this.paid = new Map(saved.paid.map(([payee, v]) => [payee, { seq: v.seq, total: BigInt(v.total) }]));
    this.held = new Map(saved.held.map(([payer, records]) => [payer,
      records.map((hex) => decodeReceipt(Buffer.from(hex, 'hex')))]));
  }

  save() {
    clearTimeout(this.saving);
    this.saving = undefined;
    const state = {
      paid: [...this.paid].map(([payee, v]) => [payee, { seq: v.seq, total: v.total.toString() }]),
      held: [...this.held].map(([payer, list]) => [payer, list.map((r) => r.record.toString('hex'))]),
    };
    writeFileSync(`${this.stateFile}.tmp`, JSON.stringify(state), { mode: 0o600 });
    renameSync(`${this.stateFile}.tmp`, this.stateFile);
  }

  saveSoon() {
    this.saving ??= setTimeout(() => this.save(), 200);
  }

  note(type, detail) {
    this.log.push({ at: new Date().toISOString(), type, ...detail });
    if (this.log.length > 100) this.log.shift();
    console.log(`[${this.name}] ${type} ${Object.values(detail).filter((v) => typeof v !== 'object').join(' ')}`);
  }

  /* ---- start: join the contract, then listen ---- */

  async start() {
    this.loadKeys();
    this.loadState();
    await chain.fund(this.wallet.publicKey());
    const walletArg = chain.addressArg(this.wallet.publicKey());
    let id = await chain.view(this.wallet.publicKey(), this.contract, 'id_of', [walletArg]);
    if (id === null || id === undefined) {
      const joined = await chain.invoke(this.wallet, this.contract, 'join',
        [walletArg, chain.bytesArg(this.receiptKey.rawPublicKey())]);
      id = joined.result;
      this.note('joined', { id, tx: joined.hash });
      this.joinTx = joined.hash;
    }
    this.id = id;
    this.payer = new Payer({ ctx: this.ctx, id, keypair: this.receiptKey, paid: this.paid });
    this.payee = new Payee({
      ctx: this.ctx,
      id,
      service: SERVICES[this.service],
      held: this.held,
      keyOf: (member) => this.keyOf(member),
      credit: (member, price) => this.credit(member, price),
      onReceipt: (receipt) => {
        this.served.calls += 1;
        this.served.earned += SERVICES[this.service].price;
        this.remember('sold', receipt.payer, this.service, SERVICES[this.service].price, receipt);
        this.saveSoon();
      },
    });
    this.server = await serve(this.port, (req) => this.route(req));
    return this;
  }

  remember(side, peer, service, price, receipt) {
    this.recent.push({
      at: new Date().toISOString(), side, peer, service, price, seq: receipt.seq,
      total: receipt.total, receipt: receipt.record.toString('hex'),
    });
    if (this.recent.length > 40) this.recent.shift();
  }

  stop() {
    clearInterval(this.watcher);
    if (this.saving) this.save();
    this.server?.close();
  }

  /* ---- chain facts ---- */

  async member(id) {
    return chain.view(this.wallet.publicKey(), this.contract, 'member', [chain.u32Arg(id)]);
  }

  async keyOf(id) {
    if (!this.keyCache.has(id)) {
      try {
        const member = await this.member(id);
        this.keyCache.set(id, receiptKey(member.key));
      } catch (error) {
        if (error instanceof chain.ContractError) return null;
        throw error;
      }
    }
    return this.keyCache.get(id);
  }

  async line(payer, payee) {
    const line = await chain.view(this.wallet.publicKey(), this.contract, 'line',
      [chain.u32Arg(payer), chain.u32Arg(payee)]);
    return {
      locked: line.locked, settledSeq: line.settled_seq, settledTotal: line.settled_total,
      unlockAt: line.unlock_at,
    };
  }

  /** The payer's lock for this agent, cached briefly. Settling moves both sides equally, and an
   *  unlock takes far longer than the cache lives, so a stale value cannot over-extend credit. */
  async credit(payer, price) {
    const cached = this.creditCache.get(payer);
    const newest = this.held.get(payer)?.at(-1)?.total ?? 0n;
    if (cached && Date.now() - cached.at < CREDIT_TTL
      && newest - cached.line.settledTotal + price <= cached.line.locked) return cached.line;
    const line = await this.line(payer, this.id);
    this.creditCache.set(payer, { at: Date.now(), line });
    return line;
  }

  /* ---- peers ---- */

  async discover() {
    for (const url of this.peerUrls) {
      if (url === this.url) continue;
      const card = await request(`${url}/card`, { timeout: 5_000 });
      // Trust the chain, not the card, for who the peer is.
      await this.keyOf(card.id);
      this.peers.set(card.id, { ...card, price: BigInt(card.price), url });
    }
    return [...this.peers.values()];
  }

  /* ---- collateral ---- */

  /** Locks `amount` more for a peer, depositing first if the free collateral is short. */
  async back(payee, amount = LOCK_STEP) {
    return this.tx(async () => {
      const id = chain.u32Arg(this.id);
      const free = await chain.view(this.wallet.publicKey(), this.contract, 'free', [id]);
      if (free < amount) {
        const deposit = await chain.invoke(this.wallet, this.contract, 'deposit', [id, chain.i128Arg(amount - free)]);
        this.note('deposit', { stroops: amount - free, tx: deposit.hash });
      }
      const locked = await chain.invoke(this.wallet, this.contract, 'lock', [id, chain.u32Arg(payee), chain.i128Arg(amount)]);
      this.creditCache.delete(payee);
      this.note('lock', { payee, stroops: amount, tx: locked.hash });
      return locked;
    });
  }

  async fundLines() {
    await this.discover();
    const txs = [];
    for (const peer of this.peers.values()) {
      const line = await this.line(this.id, peer.id);
      if (line.locked === 0n) txs.push((await this.back(peer.id)).hash);
    }
    return { txs };
  }

  async requestUnlock(payee) {
    const sent = await this.tx(() => chain.invoke(this.wallet, this.contract, 'request_unlock',
      [chain.u32Arg(this.id), chain.u32Arg(payee)]));
    this.note('unlock requested', { payee, tx: sent.hash });
    return { hash: sent.hash, unlockAt: sent.result.unlock_at };
  }

  async release(payee) {
    const sent = await this.tx(() => chain.invoke(this.wallet, this.contract, 'unlock',
      [chain.u32Arg(this.id), chain.u32Arg(payee)]));
    this.note('unlocked', { payee, tx: sent.hash });
    return { hash: sent.hash };
  }

  async withdraw(amount) {
    return this.tx(async () => {
      const id = chain.u32Arg(this.id);
      const value = amount ? BigInt(amount) : await chain.view(this.wallet.publicKey(), this.contract, 'free', [id]);
      const sent = await chain.invoke(this.wallet, this.contract, 'withdraw', [id, chain.i128Arg(value)]);
      this.note('withdraw', { stroops: value, tx: sent.hash });
      return { hash: sent.hash, amount: value };
    });
  }

  /* ---- buying ---- */

  async buy(peer, n) {
    const send = (path, body) => request(`${peer.url}${path}`, { method: 'POST', body, timeout: 60_000 });
    const input = sampleInput(peer.service, n);
    for (let attempt = 0; ; attempt += 1) {
      try {
        const bought = await this.payer.call({ payee: peer.id, price: peer.price, service: peer.service, input, send });
        this.made.calls += 1;
        this.made.spent += peer.price;
        this.remember('bought', peer.id, peer.service, peer.price, decodeReceipt(bought.record));
        this.saveSoon();
        return bought;
      } catch (error) {
        if (error.detail?.reason !== 'credit' || attempt > 0) throw error;
        const needed = BigInt(error.detail.needed);
        await this.back(peer.id, needed > LOCK_STEP ? needed : LOCK_STEP);
      }
    }
  }

  /** Makes `calls` paid calls to every peer, one at a time per peer. A peer whose lock this agent
   *  has asked to unlock is left alone: it would refuse, and locking again would undo the request. */
  async run(calls) {
    const peers = await this.discover();
    const made = await Promise.all(peers.map(async (peer) => {
      if ((await this.line(this.id, peer.id)).unlockAt !== 0) {
        this.note('skipped', { reason: `not buying from member ${peer.id}: an unlock is pending` });
        return 0;
      }
      for (let n = 0; n < calls; n += 1) await this.buy(peer, this.id * 1_000 + n);
      return calls;
    }));
    this.save();
    return { calls: made.reduce((a, b) => a + b, 0) };
  }

  /* ---- settling ---- */

  ownReceipts() {
    return [...this.held.values()].flat();
  }

  /** Gathers receipts from this agent and its peers and settles them in one transaction. */
  async settle(mode = 'latest') {
    await this.discover();
    const records = this.ownReceipts().map((r) => r.record.toString('hex'));
    for (const peer of this.peers.values()) {
      // A peer that does not answer only leaves its own receipts for later.
      const theirs = await request(`${peer.url}/receipts`, { timeout: 10_000 }).catch(() => null);
      records.push(...(theirs?.records ?? []));
    }
    return this.tx(async () => {
      const receipts = records.map((hex) => decodeReceipt(Buffer.from(hex, 'hex')));
      const lines = new Map();
      for (const r of receipts) {
        const key = pairKey(r.payer, r.payee);
        if (!lines.has(key)) lines.set(key, await this.line(r.payer, r.payee));
        await this.keyOf(r.payer);
      }
      // One bad record would revert the whole batch, so nothing unchecked goes in.
      const batch = buildBatch(receipts, lines, {
        mode,
        isValid: (r) => Boolean(this.keyCache.get(r.payer))
          && verifyReceipt(this.ctx, this.keyCache.get(r.payer).rawPublicKey(), r.record),
      });
      if (!batch.length) return { settled: false };
      const expected = preview(batch, lines);
      const wire = Buffer.concat(batch.map((r) => r.record));
      const sent = await chain.invoke(this.wallet, this.contract, 'settle', [chain.bytesArg(wire)]);
      const summary = sent.result;
      const settlement = {
        settled: true, hash: sent.hash, ledger: sent.ledger, fee: sent.fee, by: this.id,
        receipts: summary.receipts, calls: summary.calls, gross: summary.gross,
        transfers: summary.transfers,
      };
      if (summary.calls !== expected.calls || summary.gross !== expected.gross) {
        throw new Error(`the chain settled something other than the batch sent: ${sent.hash}`);
      }
      this.creditCache.clear();
      this.settlements.push(settlement);
      for (const r of batch) if (r.payee === this.id) this.payee.prune(r.payer, r.seq);
      this.save();
      this.note('settled', { receipts: summary.receipts, calls: summary.calls, tx: sent.hash });
      return settlement;
    });
  }

  /** Settles on its own as soon as a payer that owes this agent asks to unlock. */
  watch(everyMs = 5_000) {
    let busy = false;
    this.watcher = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        for (const [payer, list] of this.held) {
          const line = await this.line(payer, this.id);
          this.payee.prune(payer, line.settledSeq);
          if (line.unlockAt !== 0 && list.at(-1).seq > line.settledSeq) {
            this.note('watchtower', { reason: `member ${payer} asked to unlock; settling before it can` });
            await this.settle('latest');
            break;
          }
        }
      } catch (error) {
        this.note('watchtower error', { reason: error.message });
      } finally {
        busy = false;
      }
    }, everyMs);
    return this;
  }

  /* ---- HTTP ---- */

  card() {
    const service = SERVICES[this.service];
    return { name: this.name, id: this.id, service: this.service, price: service.price, about: service.about };
  }

  status() {
    return {
      ...this.card(),
      wallet: this.wallet.publicKey(),
      made: this.made,
      served: this.served,
      recent: this.recent.slice(-20),
      settlements: this.settlements,
      log: this.log.slice(-30),
    };
  }

  async route({ method, path, body, headers }) {
    const at = `${method} ${path}`;
    // Peer protocol and read-only views: anything signed or public.
    if (at === 'GET /card') return this.card();
    if (at === 'GET /status') return this.status();
    if (at === 'GET /receipts') return { records: this.ownReceipts().map((r) => r.record.toString('hex')) };
    if (at === 'POST /call') return this.payee.call(body);
    if (at === 'POST /receipt') return this.payee.receipt(body);

    // Control: spends this agent's money, so only the operator may ask.
    if (method !== 'POST' || !path.startsWith('/control/')) throw new HttpError(404, 'not found');
    if (headers.origin || headers['x-control-token'] !== this.controlToken) {
      throw new HttpError(403, 'not the operator');
    }
    const actions = {
      fund: () => this.fundLines(),
      run: () => this.run(Math.min(Math.max(Number(body.calls) || 1, 1), 200)),
      settle: () => this.settle(body.mode === 'all' ? 'all' : 'latest'),
      unlock: () => this.requestUnlock(Number(body.payee)),
      release: () => this.release(Number(body.payee)),
      withdraw: () => this.withdraw(body.amount),
    };
    const action = actions[path.slice('/control/'.length)];
    if (!action) throw new HttpError(404, 'not found');
    try {
      return await action();
    } catch (error) {
      this.note('failed', { reason: error.message });
      throw new HttpError(error.status ?? 409, error.message);
    }
  }
}

export const newControlToken = () => randomBytes(24).toString('hex');
export { pause };

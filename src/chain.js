// Everything that talks to Stellar testnet. No key is held here: each call is signed by the Keypair
// the caller passes in, which is also the transaction source, so its signature authorizes the call.
import {
  Address, Asset, BASE_FEE, Contract, Networks, Operation, SorobanDataBuilder, TransactionBuilder,
  nativeToScVal, rpc, scValToNative, xdr,
} from '@stellar/stellar-sdk';

export const RPC_URL = 'https://soroban-testnet.stellar.org';
export const FRIENDBOT_URL = 'https://friendbot.stellar.org';
export const NETWORK = Networks.TESTNET;
export const EXPLORER = 'https://stellar.expert/explorer/testnet';
export const NATIVE_TOKEN = Asset.native().contractId(NETWORK);
/** About 120 days of ledgers: how long deployed entries are kept alive. */
export const KEEP_LEDGERS = 2_073_600;

export const txLink = (hash) => `${EXPLORER}/tx/${hash}`;
export const contractLink = (id) => `${EXPLORER}/contract/${id}`;

export const server = new rpc.Server(RPC_URL);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const addressArg = (a) => new Address(a).toScVal();
export const u32Arg = (n) => nativeToScVal(n, { type: 'u32' });
export const i128Arg = (n) => nativeToScVal(BigInt(n), { type: 'i128' });
export const bytesArg = (b) => xdr.ScVal.scvBytes(b);

/** Creates the account with Friendbot unless it already exists. Testnet only. */
export async function fund(publicKey) {
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      return await server.getAccount(publicKey);
    } catch {
      await fetch(`${FRIENDBOT_URL}/?addr=${publicKey}`).catch(() => {});
      await pause(1500 * attempt);
    }
  }
  return server.getAccount(publicKey);
}

const builder = async (keypair, fee = BASE_FEE) => new TransactionBuilder(
  await server.getAccount(keypair.publicKey()), { fee, networkPassphrase: NETWORK });

/** A contract refusal, with the numbered error from `netsettle::Error` when there is one. */
export class ContractError extends Error {
  constructor(detail) {
    const code = /Error\(Contract, #(\d+)\)/.exec(detail)?.[1];
    super(code ? `contract error #${code} (${ERRORS[code] ?? 'unknown'})` : detail);
    this.code = code ? Number(code) : null;
  }
}

export const ERRORS = {
  1: 'Config', 2: 'UnknownMember', 3: 'AlreadyMember', 4: 'Amount', 5: 'InsufficientFree',
  6: 'Format', 7: 'Size', 8: 'Stale', 9: 'Unbacked', 10: 'UnlockNotRequested', 11: 'UnlockNotReady',
};

/** Signs, sends and waits. `tx` must already carry its Soroban resources. */
async function submit(tx, keypair) {
  tx.sign(keypair);
  let sent = await server.sendTransaction(tx);
  for (let i = 0; sent.status === 'TRY_AGAIN_LATER' && i < 5; i += 1) {
    await pause(2000);
    sent = await server.sendTransaction(tx);
  }
  if (sent.status !== 'PENDING') throw new Error(`send returned ${sent.status} for ${sent.hash}`);
  const done = await server.pollTransaction(sent.hash, { attempts: 60 });
  if (done.status !== 'SUCCESS') throw new Error(`transaction ${sent.hash} ${done.status}`);
  return { hash: sent.hash, done };
}

/** Runs one host operation: simulate to get resources, then send. */
async function run(keypair, operation) {
  const tx = (await builder(keypair)).addOperation(operation).setTimeout(120).build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new ContractError(sim.error);
  if (sim.restorePreamble) throw new Error('an entry is archived and must be restored first');
  return { ...(await submit(rpc.assembleTransaction(tx, sim).build(), keypair)), sim };
}

/** Calls a contract function in a transaction signed by `keypair`. */
export async function invoke(keypair, contractId, method, args) {
  const { hash, done } = await run(keypair, new Contract(contractId).call(method, ...args));
  return {
    hash,
    ledger: done.ledger,
    fee: done.resultXdr.feeCharged.toString(),
    result: done.returnValue ? scValToNative(done.returnValue) : null,
  };
}

/** Simulates a call without sending it: a read, or a check that it would be refused. */
export async function view(source, contractId, method, args = []) {
  const account = await server.getAccount(source);
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: NETWORK })
    .addOperation(new Contract(contractId).call(method, ...args)).setTimeout(60).build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new ContractError(sim.error);
  return sim.result?.retval ? scValToNative(sim.result.retval) : null;
}

export async function uploadWasm(keypair, wasm) {
  return (await run(keypair, Operation.uploadContractWasm({ wasm }))).hash;
}

export async function codeExists(wasmHashHex) {
  const key = xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({
    hash: Buffer.from(wasmHashHex, 'hex'),
  }));
  return (await server.getLedgerEntries(key)).entries.length === 1;
}

export async function deployContract(keypair, wasmHashHex, constructorArgs, salt) {
  const { hash, done } = await run(keypair, Operation.createCustomContract({
    address: new Address(keypair.publicKey()),
    wasmHash: Buffer.from(wasmHashHex, 'hex'),
    salt,
    constructorArgs,
  }));
  return { contract: Address.fromScVal(done.returnValue).toString(), hash, ledger: done.ledger };
}

/* ---- ledger entries: one batched read for the whole state, and lifetime extension ---- */

const dataKey = (contract, key, durability = 'persistent') => xdr.LedgerKey.contractData(
  new xdr.LedgerKeyContractData({
    contract: new Address(contract).toScAddress(),
    key,
    durability: xdr.ContractDataDurability[durability],
  }));
const tagged = (name, ...values) => xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name), ...values]);

export const instanceKey = (contract) => dataKey(contract, xdr.ScVal.scvLedgerKeyContractInstance());
export const codeKey = (wasmHashHex) => xdr.LedgerKey.contractCode(
  new xdr.LedgerKeyContractCode({ hash: Buffer.from(wasmHashHex, 'hex') }));
export const memberKeys = (contract, id, member) => [
  dataKey(contract, tagged('Member', u32Arg(id))),
  dataKey(contract, tagged('Wallet', addressArg(member.wallet))),
];
export const lineKey = (contract, payer, payee) =>
  dataKey(contract, tagged('Line', u32Arg(payer), u32Arg(payee)));
export const balanceKey = (token, holder) => dataKey(token, tagged('Balance', addressArg(holder)));

async function entries(keys) {
  const found = new Map();
  for (let i = 0; i < keys.length; i += 200) {
    const page = await server.getLedgerEntries(...keys.slice(i, i + 200));
    for (const entry of page.entries) found.set(entry.key.toXDR('base64'), entry);
  }
  return keys.map((k) => found.get(k.toXDR('base64')) ?? null);
}

const valueOf = (entry) => scValToNative(entry.val.contractData.val);

/** Members, vault balances, and the lines between `ids` (all members by default). */
export async function readState(contract, token, ids) {
  const [instance] = await entries([instanceKey(contract)]);
  if (!instance) throw new Error(`no contract at ${contract}`);
  const storage = instance.val.contractData.val.instance.storage ?? [];
  const count = Number(storage.map((e) => [scValToNative(e.key), e.val])
    .filter(([key]) => key[0] === 'Count').map(([, val]) => scValToNative(val))[0] ?? 0);
  const wanted = ids ?? [...Array(count).keys()];

  const records = await entries(wanted.map((id) => dataKey(contract, tagged('Member', u32Arg(id)))));
  const members = records.flatMap((e, i) => (e ? [{ id: wanted[i], ...valueOf(e) }] : []));
  const balances = await entries(members.map((m) => balanceKey(token, m.vault)));
  members.forEach((m, i) => {
    m.balance = balances[i] ? valueOf(balances[i]).amount : 0n;
    m.free = m.balance - m.locked;
  });

  const pairs = members.flatMap((a) => members.filter((b) => b.id !== a.id).map((b) => [a.id, b.id]));
  const lineEntries = await entries(pairs.map(([p, q]) => lineKey(contract, p, q)));
  const lines = pairs.map(([payer, payee], i) => {
    const line = lineEntries[i] ? valueOf(lineEntries[i]) : null;
    return {
      payer,
      payee,
      locked: line?.locked ?? 0n,
      settledSeq: line?.settled_seq ?? 0,
      settledTotal: line?.settled_total ?? 0n,
      unlockAt: line?.unlock_at ?? 0,
    };
  });
  const { sequence } = await server.getLatestLedger();
  return { contract, token, count, members, lines, ledger: sequence };
}

/** The contract's `settled` events still held by the RPC server (about a week). */
export async function settlements(contract, fromLedger) {
  const { sequence } = await server.getLatestLedger();
  const filters = [{ type: 'contract', contractIds: [contract], topics: [[xdr.ScVal.scvSymbol('settled').toXDR('base64'), '**']] }];
  let page = await server.getEvents({ startLedger: Math.max(fromLedger, sequence - 100_000), filters, limit: 100 });
  const events = [...page.events];
  // The server scans a bounded ledger range per request, so follow the cursor to the tip.
  for (let i = 0; i < 12 && page.cursor; i += 1) {
    const next = await server.getEvents({ cursor: page.cursor, filters, limit: 100 });
    events.push(...next.events);
    if (next.cursor === page.cursor) break;
    page = next;
  }
  return events.map((e) => ({ hash: e.txHash, ledger: e.ledger, at: e.ledgerClosedAt, ...scValToNative(e.value) }));
}

/** Extends entries to live at least KEEP_LEDGERS from now. Anyone may pay for this. */
export async function extend(keypair, keys) {
  const hashes = [];
  for (let i = 0; i < keys.length; i += 40) {
    const data = new SorobanDataBuilder().setReadOnly(keys.slice(i, i + 40)).build();
    const tx = (await builder(keypair)).setSorobanData(data)
      .addOperation(Operation.extendFootprintTtl({ extendTo: KEEP_LEDGERS }))
      .setTimeout(120).build();
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new ContractError(sim.error);
    hashes.push((await submit(rpc.assembleTransaction(tx, sim).build(), keypair)).hash);
  }
  return hashes;
}

/** The ledger each entry lives until, or null if it does not exist. */
export async function liveUntil(keys) {
  return (await entries(keys)).map((e) => e?.liveUntilLedgerSeq ?? null);
}

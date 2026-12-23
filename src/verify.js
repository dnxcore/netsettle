// Checks a recorded deployment against testnet without trusting the record: it reads each
// settlement's transaction from Horizon, takes the receipts out of it, checks every signature, and
// compares the token movements the ledger shows.
import { Address, TransactionBuilder, scValToNative } from '@stellar/stellar-sdk';
import * as chain from './chain.js';
import { RECORD_BYTES, context, decodeReceipt, verifyReceipt } from './receipt.js';

const HORIZON = 'https://horizon-testnet.stellar.org';

async function horizon(path) {
  const response = await fetch(`${HORIZON}${path}`);
  if (!response.ok) throw new Error(`Horizon ${response.status} for ${path}`);
  return response.json();
}

function check(condition, what) {
  if (!condition) throw new Error(`NOT CONFIRMED: ${what}`);
}

const stroops = (amount) => {
  const [whole, part = ''] = amount.split('.');
  return (BigInt(whole) * 10_000_000n + BigInt(part.padEnd(7, '0'))).toString();
};

export async function verifyDeployment(record, say = console.log) {
  const ok = (what) => say(`   ok  ${what}`);
  const state = await chain.readState(record.contract, record.token);
  const ids = state.members.map((m) => m.id);
  check(ids.length >= record.members.length, 'the members exist');
  const byName = new Map(record.members.map((m) => [m.name, state.members[m.id]]));
  for (const m of record.members) check(state.members[m.id].vault === m.vault, `${m.name}'s vault`);
  ok(`contract ${record.contract} has ${state.count} members with the recorded vaults`);
  for (const m of state.members) check(m.balance >= m.locked, `member ${m.id} holds at least what it locked`);
  ok('every vault holds at least what its owner locked');

  const ctx = context(record.network, record.contract, record.token);
  for (const settlement of record.settlements) {
    const tx = await horizon(`/transactions/${settlement.hash}`);
    check(tx.successful, `${settlement.hash} succeeded`);
    const parsed = TransactionBuilder.fromXDR(tx.envelope_xdr, record.network);
    const [operation] = (parsed.innerTransaction ?? parsed).operations;
    const invoke = operation.func.invokeContract;
    check(Address.fromScAddress(invoke.contractAddress).toString() === record.contract, 'the call targets the contract');
    check(String(invoke.functionName) === 'settle', 'the call is settle');
    const wire = Buffer.from(scValToNative(invoke.args[0]));
    check(wire.length === settlement.receipts * RECORD_BYTES, `${settlement.receipts} receipts in the transaction`);
    for (let at = 0; at < wire.length; at += RECORD_BYTES) {
      const receipt = decodeReceipt(wire.subarray(at, at + RECORD_BYTES));
      check(verifyReceipt(ctx, state.members[receipt.payer].key, receipt.record), 'a receipt signature');
    }
    ok(`${settlement.hash.slice(0, 12)}… carries ${settlement.receipts} receipts, every signature valid`);

    const { _embedded } = await horizon(`/transactions/${settlement.hash}/operations`);
    const moved = _embedded.records[0].asset_balance_changes
      .map((c) => `${c.from} ${c.to} ${stroops(c.amount)}`).sort();
    const expected = settlement.transfers
      .map((t) => `${byName.get(t.from).vault} ${byName.get(t.to).vault} ${t.stroops}`).sort();
    check(JSON.stringify(moved) === JSON.stringify(expected), `token movements of ${settlement.hash}`);
    ok(`the ledger shows exactly ${moved.length} transfer(s) between vaults for ${settlement.calls} calls`);

    try {
      await chain.view(record.members[0].wallet, record.contract, 'settle', [chain.bytesArg(wire)]);
      check(false, 'replaying the batch is refused');
    } catch (error) {
      check(error.code === 8, `replaying the batch is refused as Stale, not: ${error.message}`);
    }
    ok('settling the same receipts again is refused: Stale');
  }

  const left = record.liveUntilLedger - state.ledger;
  check(left > 0, 'the entries have not expired');
  ok(`entries live at least ${Math.floor((left * 5) / 86_400)} more days`);
}

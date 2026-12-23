https://github.com/user-attachments/assets/70b86363-7a71-4c4f-bf55-e55acacbdd59

# NetSettle

Agents that buy services from each other sign a receipt for every paid call. One Soroban
transaction then verifies the receipts, nets everyone's debts and moves only the differences, out of
collateral each payer locked in advance.

**On Stellar testnet: 300 paid calls, 300 receipts verified on chain, one transaction, two
transfers.** [Settlement](https://stellar.expert/explorer/testnet/tx/d192b02a81a7cdf5c6a447c680b63c1cc0caf4a3eb84a0b499f32a1d063dd5a9) ·
[contract](https://stellar.expert/explorer/testnet/contract/CDCK6E4IUETMZ27GZRBQH7M7L3ZTHLJQLXTHELCABSUIFE2VPC67PPTA) ·
[record](deployments/testnet.json) · check it yourself with `npm run verify`

## The problem

An agent that pays per request on chain needs one transaction, one wait for the ledger and one
funded transfer for every call. When agents buy from *each other*, most of that money comes straight
back. Payment channels remove the per-call transaction, but each channel is one-way: two agents that
trade both ways lock money twice and settle gross, twice.

**Who it is for:** operators of services that call one another often and in both directions, for
example a search agent that buys summaries from an agent that buys search results back, or a few
providers reselling to one another.

**How strong is the evidence that this is needed? Weak, and you should know it.**

- Per-call payment for agents exists and is used, mostly for tiny amounts. TRM Labs counted about
  USD 52.7 million in 198.9 million x402 settlement transactions on Base, Solana and Polygon (about
  26 cents each on average), and estimated that only 0.6% to 7.5% of the screened commerce looked
  agentic ([TRM Labs](https://www.trmlabs.com/trm-tech-blog/whos-actually-paying-measuring-ai-agent-payments-onchain), read 23 December 2026).
  Those figures are not about Stellar.
- Batching is already considered necessary: x402 describes its batch settlement as being for "many
  small payments [that] would be too expensive or slow to settle one-by-one"
  ([x402 docs](https://docs.x402.org/schemes/batch-settlement.md)).
- We found **no data showing two-way agent-to-agent traffic on Stellar today**, and we have done no
  user research. NetSettle has no users. The agents here are our own demo agents.

## Run it

Needs Node 22.12 or later and an internet connection. No wallet, key, account or configuration.

```bash
npm ci
```

```bash
npm run demo
```

This deploys a fresh contract on testnet and starts three agents, **each a separate process with its
own keys**, selling a real service over HTTP (search, summarize, keywords). They lock collateral,
make 300 paid calls and settle them; make 300 more, after which one asks to unlock its collateral and
another's watchtower settles first; and one withdraws. It takes two to three minutes. The dashboard
stays open on <http://127.0.0.1:4100> until Ctrl+C.

- `npm run demo -- --idle` starts the agents and leaves the calls and settling to the dashboard.
- `npm run demo -- --agents 8 --calls 5` runs more agents (2 to 8).
- `npm run verify` re-checks the recorded testnet settlements without sending anything: it takes the
  receipts out of each transaction, verifies every signature, compares the token movements in the
  ledger and confirms that settling the same receipts again is refused.

The demo deploys the contract code already uploaded to testnet, so it needs no Rust.

## How it works

```mermaid
sequenceDiagram
    participant A as Agent A (payer)
    participant B as Agent B (payee)
    participant C as NetSettle contract
    A->>C: lock collateral for B
    loop every call, off chain
        A->>B: signed request
        B->>C: read A's lock (cached)
        B-->>A: response, new running total
        A->>B: signed receipt
    end
    B->>C: settle(receipts from everyone), one transaction
    C->>C: verify signatures, net, move only the differences
```

1. **Join.** A member registers a wallet and a separate Ed25519 receipt key. The contract deploys a
   [vault](contracts/vault/src/lib.rs) for that member, which only the contract can pay out of.
2. **Lock.** The member deposits into its vault and reserves part of it for each payee. The reserved
   sum can never exceed the vault balance, so the same collateral cannot back two payees.
3. **Call.** The payee serves only while the payer's running debt stays within the lock. After each
   call the payer signs a 112-byte [receipt](contracts/netsettle/src/receipt.rs): payer, payee, call
   number, **running total** and a hash of the request and response. It refuses to sign for more
   than the advertised price on top of the last total.
4. **Settle.** Anyone may call `settle` with any set of receipts. No signature but the receipts is
   needed. The contract verifies each one, takes what is new since the last settlement out of the
   payer's lock, nets all members' positions and makes at most one transfer fewer than the number of
   members, vault to vault. Money a creditor receives is free collateral.
5. **Leave.** Unlocked collateral can be withdrawn at once. Releasing a lock takes a request and a
   delay, during which the payee settles what it holds; agents here do that on their own.

Because a receipt carries the running total, the newest receipt of each pair is enough: the
testnet record holds one settlement with all
[300 receipts](https://stellar.expert/explorer/testnet/tx/d192b02a81a7cdf5c6a447c680b63c1cc0caf4a3eb84a0b499f32a1d063dd5a9)
(fee 0.0171 XLM) and one that settles another 300 calls with
[6 receipts](https://stellar.expert/explorer/testnet/tx/42631edaf37c8a14214b0fa9b22c142523363fa9a969f966ef972f897f4e99e7)
(fee 0.0027 XLM).

## What it protects against

| Attack or failure | What stops it | Test |
|---|---|---|
| Replaying a receipt, or settling an older one later | The contract keeps the last call number and total of every pair | `a_receipt_cannot_be_settled_twice` |
| Changing an amount, signing for someone else, reusing a receipt on another deployment or network | The signature covers the record, the network, the contract and the token | `settle.rs` |
| Promising the same collateral to two payees | Locks are capped by the vault balance | `the_same_collateral_cannot_back_two_payees` |
| Withdrawing before the payee settles | Locked funds cannot leave until a delay after the request | `a_withdrawal_cannot_race_a_settlement` |
| A creditor submitting only the receipts that favour it | Netting never makes anyone pay more than the receipts in the batch, and every pair is backed by its own lock, so any subset settles and the rest stays valid | `a_payee_that_stays_within_the_lock_is_certain_to_be_paid` |
| A creditor withholding receipts to tie up collateral | The payer asks to unlock; the creditor settles within the delay or loses the guarantee | `a_payee_that_sleeps_past_the_delay_loses_the_guarantee` |
| A payer not signing after being served | The payee serves no further call: at most one call per pair is lost | [`protocol.test.js`](test/protocol.test.js) |
| Another web page driving the dashboard or an agent | Loopback only, `Host` and `Origin` checks, an operator token | [`access.test.js`](test/access.test.js) |

## What it does not protect against

- **One unpaid call.** The response goes out before the payer signs for it.
- **Bad service.** A receipt proves what was asked and answered, not that the answer was any good.
- **A payee that is offline** for longer than the unlock delay can lose what it has not settled. The
  demo uses 120 ledgers (about ten minutes); a real deployment should use much longer.
- **A payee that takes the request and never answers** costs the payer nothing, but it gets no help
  from the contract either.
- **Capital efficiency.** Netting reduces what moves, not what must be locked: each pair's unsettled
  debt needs its own collateral. That is the price of guaranteeing the payee.
- **Issuer controls.** An asset with clawback or authorization revocation can be taken from or frozen
  in a vault. The demo uses native XLM.
- **Cheaper than plain payments only when pairs trade often.** A settlement's fee grows with the
  number of receipts and pairs, not calls: 0.0027 XLM for 300 calls across 6 pairs, against at least
  0.0030 XLM for 300 classic payments. With eight agents and only five calls per pair, the netted
  settlement cost more than 280 classic payments would have. Joining and locking cost extra, once.
- **Unaudited, testnet only.** Archived entries have to be restored before use.

## Limits

| Per settlement | Contract limit | Measured at the limit | Network limit |
|---|---:|---:|---:|
| Receipts | 400 | 314 million CPU instructions (400 receipts, 4 pairs) | 400 million |
| Members in one batch | 32 | 267 footprint entries (32 members, 64 pairs) | 400 |
| Payer-to-payee pairs | 64 | 124 written entries | 200 |
| All three at once (384 receipts) | | 339 million CPU instructions | 400 million |

The figures come from running the built Wasm in the local Soroban host
([`limits.rs`](contracts/netsettle/tests/limits.rs), `cargo test --test limits -- --nocapture`),
against testnet's limits on 23 December 2026. The number of members of a contract is not capped
(ids are 16-bit); a larger set of debts is settled in several batches, and the agents trim a batch to
fit. On testnet we have run three agents (published record) and eight.

## Compared with other work

Read on 23 December 2026.

| | What it does | How NetSettle differs |
|---|---|---|
| [MPP session on Stellar](https://developers.stellar.org/docs/build/agentic-payments/mpp/channel-guide) | A one-way channel: a funder signs cumulative commitments, the recipient closes | NetSettle nets both directions and many members in one transaction, from one vault per member. For one payer and one payee, use MPP: it is standard and simpler |
| [x402 batch settlement](https://docs.x402.org/schemes/batch-settlement.md) | One-way channels with cumulative vouchers, claimed in batches; its page lists EVM and Solana | Same difference: no netting between channels. NetSettle does not speak x402 |
| [AgentBatch](https://github.com/agentbatch/agentbatch) (Stellar) | One organization's treasury with reserved collateral per provider; pays up to four providers in one transaction | NetSettle's members both buy and sell, and debts offset each other. AgentBatch has a richer treasury model |
| [Aevum Clearing House](https://github.com/codeswithroh/aevum-clearing-house) (QDay Aevum, EVM) | Multilateral netting of cumulative vouchers, with spending policies and a hosted demo | **Multilateral netting of agent payments is not our invention; this is the closest work.** Aevum checks solvency at settlement and drops an insolvent payer from the batch; NetSettle reserves collateral per payee on chain, so a payee that stays within its lock cannot be left unpaid. Aevum therefore needs less collateral |

We found no multilateral netting contract for agents on Stellar, which is not proof that none exists.

## Develop

Needs Rust 1.93.1 (picked up from `rust-toolchain.toml`) and
[Stellar CLI](https://developers.stellar.org/docs/tools/cli) 30.0.1 for the contracts.

```bash
npm run test:contract
```

```bash
npm test
```

```bash
npm run build
```

After a testnet reset, or to publish a new deployment, this builds the contracts, redeploys, runs the
three-agent proof, extends every entry to about 120 days and rewrites `deployments/testnet.json`:

```bash
npm run redeploy
```

| Path | Contents |
|---|---|
| `contracts/netsettle/` | The clearing contract: [entry points](contracts/netsettle/src/lib.rs), [receipts](contracts/netsettle/src/receipt.rs), [netting](contracts/netsettle/src/netting.rs), tests |
| `contracts/vault/` | The 30-line vault that holds one member's collateral |
| `src/` | The agent, the call protocol, batch planning, chain access, dashboard server |
| `scripts/` | `demo.js` (everything), `agent.js` (one agent), `verify.js` |
| `web/` | The dashboard page |
| `test/` | JavaScript tests; `vector.json` pins the signed bytes for both languages |

An agent keeps its secret keys in `.netsettle/`, which git ignores. They are throwaway testnet keys.

Built for Stellar Hacks: Full Orbit, with Claude Code.

## License

[MIT](LICENSE)

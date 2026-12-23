// The whole product on testnet: a fresh contract, separate agent processes that each hold only
// their own keys, paid calls between them over HTTP, settlement, and the dashboard.
//
//   npm run demo                 run it, then keep the dashboard open on http://127.0.0.1:4100
//   npm run demo -- --idle       start the agents and fund their locks; drive the rest from the page
//   npm run demo -- --exit       run it and stop
//   npm run redeploy             rebuild, run it and rewrite deployments/testnet.json
//
// Options: --calls 50 (per peer)  --agents 3  --delay 120 (unlock delay, ledgers)  --port 4100
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from 'vite';
import { newControlToken, pause } from '../src/agent.js';
import * as chain from '../src/chain.js';
import { startDashboard } from '../src/dashboard.js';
import { DEPLOYMENT_FILE, deploy } from '../src/deploy.js';
import { request } from '../src/http.js';
import { verifyDeployment } from '../src/verify.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const NAMES = ['scout', 'editor', 'tagger', 'indexer', 'critic', 'router', 'planner', 'clerk'];
const SERVICES = ['search', 'summarize', 'keywords'];

const { values } = parseArgs({
  options: {
    calls: { type: 'string', default: '50' },
    agents: { type: 'string', default: '3' },
    delay: { type: 'string', default: '120' },
    port: { type: 'string', default: '4100' },
    record: { type: 'boolean', default: false },
    exit: { type: 'boolean', default: false },
    idle: { type: 'boolean', default: false },
  },
});
const calls = Number(values.calls);
const size = Number(values.agents);
const port = Number(values.port);
if (!(size >= 2 && size <= NAMES.length)) throw new Error(`--agents takes 2 to ${NAMES.length}`);
if (values.record && (size !== 3 || calls !== 50 || values.idle)) {
  throw new Error('--record is the published proof: three agents, fifty calls, not idle');
}

const say = (...line) => console.log(...line);
const xlm = (stroops) => `${Number(stroops) / 1e7} XLM`;
const controlToken = newControlToken();
const children = [];
const stop = () => children.forEach((c) => c.kill());
process.on('exit', stop);
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(0));

say('1. Deploying a fresh contract on Stellar testnet');
const { deployer, deployment } = await deploy({ unlockDelayLedgers: Number(values.delay) });
say(`   ${chain.contractLink(deployment.contract)}`);

say(`2. Starting ${size} agent processes, each with its own keys`);
const state = `.netsettle/${deployment.contract.slice(0, 8)}`;
const urls = Array.from({ length: size }, (_, i) => `http://127.0.0.1:${port + 1 + i}`);
const agents = urls.map((url, i) => ({ url, name: NAMES[i], service: SERVICES[i % SERVICES.length] }));

const control = (agent, action, body = {}) => request(`${agent.url}/control/${action}`, {
  method: 'POST', body, headers: { 'x-control-token': controlToken },
});

// One at a time, so that member ids follow the order of the names.
for (const [i, agent] of agents.entries()) {
  const child = spawn(process.execPath, ['scripts/agent.js',
    '--name', agent.name, '--service', agent.service, '--port', String(port + 1 + i),
    '--contract', deployment.contract, '--peers', urls.join(','), '--state', state,
  ], { cwd: ROOT, stdio: 'inherit', env: { ...process.env, NETSETTLE_CONTROL_TOKEN: controlToken } });
  children.push(child);
  for (;;) {
    if (child.exitCode !== null) throw new Error(`${agent.name} exited; see its output above`);
    const card = await request(`${agent.url}/card`, { timeout: 2_000 }).catch(() => null);
    if (card) {
      if (card.name !== agent.name) throw new Error(`port ${port + 1 + i} is taken by another agent`);
      agent.id = card.id;
      break;
    }
    await pause(500);
  }
}

// The page is plain files, built on each run so that it matches the source.
await build({ root: `${ROOT}web`, logLevel: 'warn' });
await startDashboard({
  port, contract: deployment.contract, token: deployment.token, agents: urls,
  controlToken, fromLedger: deployment.deployLedger,
});
say(`   dashboard: http://127.0.0.1:${port}`);

say('3. Each agent locks collateral for each peer it will buy from');
await Promise.all(agents.map((a) => control(a, 'fund')));

if (values.idle) {
  say('\nAgents are ready and idle. Run calls and settle from the dashboard. Ctrl+C stops.');
} else {
  await proof();
}
if (values.exit) process.exit(0);
if (!values.idle) say(`\nThe dashboard stays open: http://127.0.0.1:${port}   Ctrl+C stops.`);

async function proof() {
  const read = () => chain.readState(deployment.contract, deployment.token);
  const balances = (s) => Object.fromEntries(s.members.map((m) => [agents[m.id].name, m.balance]));
  const named = (settlement) => ({
    ...settlement,
    submittedBy: agents[settlement.by].name,
    transfers: settlement.transfers.map((t) => ({ from: agents[t.from].name, to: agents[t.to].name, stroops: t.amount.toString() })),
    by: undefined,
    settled: undefined,
  });
  const show = (s) => {
    say(`   ${s.receipts} receipts, ${s.calls} calls, gross ${xlm(s.gross)}, fee ${xlm(s.fee)}`);
    for (const t of s.transfers) say(`   ${agents[t.from].name} -> ${agents[t.to].name}: ${xlm(t.amount)}`);
    say(`   ${chain.txLink(s.hash)}`);
  };

  const total = calls * size * (size - 1);
  say(`4. ${total} paid calls between the agents, one signed receipt each`);
  await Promise.all(agents.map((a) => control(a, 'run', { calls })));

  say('5. Settling every receipt in one transaction');
  const before = await read();
  const first = await control(agents[0], 'settle', { mode: 'all' });
  const after = await read();
  show(first);

  say(`6. ${total} more calls; then ${agents[size - 1].name} asks to unlock what it locked for ${agents[0].name}`);
  await Promise.all(agents.map((a) => control(a, 'run', { calls })));
  const unlock = await control(agents[size - 1], 'unlock', { payee: agents[0].id });
  say(`   asked at ${chain.txLink(unlock.hash)}; ${agents[0].name}'s watchtower should settle before it can`);
  let second;
  for (let i = 0; !second && i < 60; i += 1) {
    await pause(3_000);
    second = (await request(`${agents[0].url}/status`)).settlements[1];
  }
  if (!second) throw new Error('the watchtower did not settle');
  show(second);

  say(`7. ${agents[1].name} withdraws the collateral it has not locked`);
  const withdrawal = await control(agents[1], 'withdraw');
  say(`   ${xlm(withdrawal.amount)}: ${chain.txLink(withdrawal.hash)}`);

  if (!values.record) return;
  say('8. Extending every entry to about 120 days, writing and checking the record');
  const final = await read();
  const keys = [
    ...final.members.flatMap((m) => [...chain.memberKeys(deployment.contract, m.id, m),
      chain.instanceKey(m.vault), chain.balanceKey(deployment.token, m.vault)]),
    ...final.lines.filter((l) => l.locked || l.settledSeq).map((l) => chain.lineKey(deployment.contract, l.payer, l.payee)),
  ];
  await chain.extend(deployer, keys);
  const until = await chain.liveUntil([chain.instanceKey(deployment.contract), ...keys]);
  const record = {
    ...deployment,
    recordedAt: new Date().toISOString(),
    liveUntilLedger: Math.min(...until.filter((n) => n !== null)),
    participants: 'three agent processes, each with its own keys, all run by one operator on one machine',
    members: final.members.map((m) => ({ id: m.id, name: agents[m.id].name, service: agents[m.id].service, wallet: m.wallet, vault: m.vault })),
    calls: total * 2,
    settlements: [named(first), named(second)],
    balancesBeforeFirst: balances(before),
    balancesAfterFirst: balances(after),
    unlockRequestTx: unlock.hash,
    withdrawTx: withdrawal.hash,
  };
  mkdirSync(dirname(DEPLOYMENT_FILE), { recursive: true });
  writeFileSync(DEPLOYMENT_FILE, `${JSON.stringify(record, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`);
  await verifyDeployment(JSON.parse(JSON.stringify(record, (_, v) => (typeof v === 'bigint' ? v.toString() : v))), say);
}

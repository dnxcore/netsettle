// Runs one agent in this process:
//   node scripts/agent.js --name scout --service search --port 4101 --contract C... \
//     --peers http://127.0.0.1:4102,http://127.0.0.1:4103
// Its keys are created in <state>/<name>/ (default .netsettle/agents) and stay there. The control
// routes need the token in NETSETTLE_CONTROL_TOKEN.
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { Agent } from '../src/agent.js';
import { NATIVE_TOKEN } from '../src/chain.js';

const { values } = parseArgs({
  options: {
    name: { type: 'string' },
    service: { type: 'string' },
    port: { type: 'string' },
    contract: { type: 'string' },
    peers: { type: 'string', default: '' },
    state: { type: 'string', default: '.netsettle/agents' },
  },
});
for (const required of ['name', 'service', 'port', 'contract']) {
  if (!values[required]) throw new Error(`--${required} is required`);
}

const agent = new Agent({
  name: values.name,
  dir: join(values.state, values.name),
  port: Number(values.port),
  contract: values.contract,
  token: NATIVE_TOKEN,
  service: values.service,
  peers: values.peers.split(',').filter(Boolean),
  controlToken: process.env.NETSETTLE_CONTROL_TOKEN,
});
await agent.start();
agent.watch();
console.log(`[${agent.name}] member ${agent.id} selling ${agent.service} on ${agent.url}`);
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    agent.stop();
    process.exit(0);
  });
}

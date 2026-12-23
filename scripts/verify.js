// `npm run verify`: confirms the claims in deployments/testnet.json against testnet. Read-only.
import { published } from '../src/deploy.js';
import { verifyDeployment } from '../src/verify.js';

const record = published();
if (!record?.settlements) {
  console.error('deployments/testnet.json has no recorded run');
  process.exit(1);
}
console.log(`Checking ${record.contract} on Stellar testnet`);
await verifyDeployment(record);
console.log('All confirmed.');

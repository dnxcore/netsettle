// Deploys a NetSettle instance to testnet. The deployer is a throwaway Friendbot account: the
// contract has no admin, so nothing depends on keeping its key.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Keypair } from '@stellar/stellar-sdk';
import * as chain from './chain.js';

export const DEPLOYMENT_FILE = fileURLToPath(new URL('../deployments/testnet.json', import.meta.url));
const WASM = (name) => fileURLToPath(new URL(`../contracts/target/wasm32v1-none/release/${name}.wasm`, import.meta.url));

export const published = () => (existsSync(DEPLOYMENT_FILE) ? JSON.parse(readFileSync(DEPLOYMENT_FILE, 'utf8')) : null);

/** Uses the local build if there is one, else the code the published deployment already uploaded. */
async function ensureCode(deployer, name, file, record) {
  const local = existsSync(WASM(file)) ? readFileSync(WASM(file)) : null;
  const wasmHash = local ? createHash('sha256').update(local).digest('hex') : record?.code[name].wasmHash;
  if (!wasmHash) throw new Error('no contract code: run `stellar contract build --manifest-path contracts/Cargo.toml`');
  if (await chain.codeExists(wasmHash)) {
    const same = record?.code[name].wasmHash === wasmHash;
    return { wasmHash, uploadTx: same ? record.code[name].uploadTx : null };
  }
  if (!local) {
    throw new Error('testnet no longer holds the contract code (reset?): '
      + 'run `stellar contract build --manifest-path contracts/Cargo.toml` first');
  }
  return { wasmHash, uploadTx: await chain.uploadWasm(deployer, local) };
}

export async function deploy({ unlockDelayLedgers }) {
  const deployer = Keypair.random();
  await chain.fund(deployer.publicKey());
  const record = published();
  const code = {
    netsettle: await ensureCode(deployer, 'netsettle', 'netsettle', record),
    vault: await ensureCode(deployer, 'vault', 'netsettle_vault', record),
  };
  const sent = await chain.deployContract(deployer, code.netsettle.wasmHash, [
    chain.addressArg(chain.NATIVE_TOKEN),
    chain.bytesArg(Buffer.from(code.vault.wasmHash, 'hex')),
    chain.u32Arg(unlockDelayLedgers),
  ], randomBytes(32));
  await chain.extend(deployer, [
    chain.instanceKey(sent.contract),
    chain.codeKey(code.netsettle.wasmHash),
    chain.codeKey(code.vault.wasmHash),
  ]);
  return {
    deployer,
    deployment: {
      network: chain.NETWORK,
      token: chain.NATIVE_TOKEN,
      unlockDelayLedgers,
      code,
      contract: sent.contract,
      deployTx: sent.hash,
      deployLedger: sent.ledger,
    },
  };
}

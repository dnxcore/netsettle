//! A NetSettle deployment with real members, vaults, a Stellar Asset Contract and real signatures.
//! The vault is deployed from its Wasm, so run `stellar contract build` before `cargo test`.
#![allow(dead_code)]

use ed25519_dalek::{Signer, SigningKey};
use netsettle::{NetSettle, NetSettleClient, Summary};
use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    token,
    xdr::ToXdr,
    Address, Bytes, BytesN, Env,
};

pub const VAULT_WASM: &[u8] =
    include_bytes!("../../../target/wasm32v1-none/release/netsettle_vault.wasm");
pub const DELAY: u32 = 100;
pub const FUNDS: i128 = 1_000_000;

pub struct Member {
    pub id: u32,
    pub wallet: Address,
    pub key: SigningKey,
    pub vault: Address,
}

pub struct Net {
    pub env: Env,
    pub client: NetSettleClient<'static>,
    pub token: token::Client<'static>,
    pub members: Vec<Member>,
}

impl Net {
    /// `n` members, each holding `FUNDS` in its wallet and nothing in its vault.
    pub fn new(n: u32) -> Self {
        Self::with_contract(n, None)
    }

    pub fn with_contract(n: u32, wasm: Option<&[u8]>) -> Self {
        let env = Env::default();
        env.mock_all_auths_allowing_non_root_auth();
        env.ledger().set_min_persistent_entry_ttl(3_000_000);
        env.ledger().set_min_temp_entry_ttl(3_000_000);
        env.ledger().set_max_entry_ttl(3_110_400);
        let asset = env.register_stellar_asset_contract_v2(Address::generate(&env));
        let vault_hash = env.deployer().upload_contract_wasm(VAULT_WASM);
        let args = (asset.address(), vault_hash, DELAY);
        let contract = match wasm {
            Some(wasm) => env.register(wasm, args),
            None => env.register(NetSettle, args),
        };
        let client = NetSettleClient::new(&env, &contract);
        let token = token::Client::new(&env, &asset.address());
        let members = (0..n)
            .map(|i| {
                let mut seed = [7u8; 32];
                seed[..4].copy_from_slice(&i.to_be_bytes());
                let key = SigningKey::from_bytes(&seed);
                let wallet = Address::generate(&env);
                token::StellarAssetClient::new(&env, &asset.address()).mint(&wallet, &FUNDS);
                let public = BytesN::from_array(&env, &key.verifying_key().to_bytes());
                let id = client.join(&wallet, &public);
                let vault = client.member(&id).vault;
                Member {
                    id,
                    wallet,
                    key,
                    vault,
                }
            })
            .collect();
        Net {
            env,
            client,
            token,
            members,
        }
    }

    /// Deposits and locks `amount` from `payer` for `payee`.
    pub fn back(&self, payer: u32, payee: u32, amount: i128) {
        self.client.deposit(&payer, &amount);
        self.client.lock(&payer, &payee, &amount);
    }

    pub fn balance(&self, id: u32) -> i128 {
        self.token.balance(&self.members[id as usize].vault)
    }

    pub fn context(&self) -> [u8; 32] {
        let env = &self.env;
        let mut preimage = Bytes::from_slice(env, b"NETSETTLE:v2:context\0");
        preimage.extend_from_array(&env.ledger().network_id().to_array());
        preimage.append(&self.client.address.clone().to_xdr(env));
        preimage.append(&self.token.address.clone().to_xdr(env));
        env.crypto().sha256(&preimage).to_array()
    }

    /// One 112-byte record signed by the payer.
    pub fn receipt(&self, payer: u32, payee: u32, seq: u32, total: u64) -> Vec<u8> {
        sign(
            &self.context(),
            &self.members[payer as usize].key,
            body(payer, payee, seq, total),
        )
    }

    pub fn wire(&self, records: &[Vec<u8>]) -> Bytes {
        Bytes::from_slice(&self.env, &records.concat())
    }

    pub fn settle(&self, records: &[Vec<u8>]) -> Summary {
        self.client.settle(&self.wire(records))
    }

    pub fn settle_error(&self, records: &[Vec<u8>]) -> netsettle::Error {
        self.client
            .try_settle(&self.wire(records))
            .expect_err("settle should fail")
            .expect("a contract error, not a host error")
    }

    pub fn advance(&self, ledgers: u32) {
        self.env.ledger().with_mut(|l| l.sequence_number += ledgers);
    }
}

pub fn body(payer: u32, payee: u32, seq: u32, total: u64) -> Vec<u8> {
    let mut body = Vec::new();
    body.extend_from_slice(&(payer as u16).to_be_bytes());
    body.extend_from_slice(&(payee as u16).to_be_bytes());
    body.extend_from_slice(&seq.to_be_bytes());
    body.extend_from_slice(&total.to_be_bytes());
    body.extend_from_slice(&[0xab; 32]); // digest of the call's request and response
    body
}

pub fn sign(context: &[u8; 32], key: &SigningKey, body: Vec<u8>) -> Vec<u8> {
    let message = [b"NETSETTLE:v2:receipt\0".as_slice(), context, &body].concat();
    [body, key.sign(&message).to_bytes().to_vec()].concat()
}

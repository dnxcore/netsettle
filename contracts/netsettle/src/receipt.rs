//! The signed receipt a payer hands to a payee after each paid call.
//!
//! A receipt is cumulative: it states how much the payer has ever owed this payee on this contract,
//! and how many calls that covers. A later receipt therefore replaces every earlier one.
//!
//! Wire record (112 bytes, big endian): payer id u16 | payee id u16 | seq u32 | total u64 |
//! call digest [32] | Ed25519 signature [64].

use soroban_sdk::{xdr::ToXdr, Address, Bytes, BytesN, Env};

pub const RECORD: u32 = 112;
const SIGNED: usize = 48;
const RECEIPT_DOMAIN: &[u8] = b"NETSETTLE:v2:receipt\0";
const CONTEXT_DOMAIN: &[u8] = b"NETSETTLE:v2:context\0";

pub struct Receipt {
    pub payer: u32,
    pub payee: u32,
    pub seq: u32,
    pub total: u64,
    body: [u8; SIGNED],
    signature: [u8; 64],
}

impl Receipt {
    /// Reads record `index`. The caller has checked that the wire holds that many whole records.
    pub fn read(wire: &Bytes, index: u32) -> Self {
        let start = index * RECORD;
        let mut raw = [0u8; RECORD as usize];
        wire.slice(start..start + RECORD).copy_into_slice(&mut raw);
        let mut body = [0u8; SIGNED];
        body.copy_from_slice(&raw[..SIGNED]);
        let mut signature = [0u8; 64];
        signature.copy_from_slice(&raw[SIGNED..]);
        let [p0, p1, q0, q1, s0, s1, s2, s3, t0, t1, t2, t3, t4, t5, t6, t7, ..] = body;
        Receipt {
            payer: u32::from(u16::from_be_bytes([p0, p1])),
            payee: u32::from(u16::from_be_bytes([q0, q1])),
            seq: u32::from_be_bytes([s0, s1, s2, s3]),
            total: u64::from_be_bytes([t0, t1, t2, t3, t4, t5, t6, t7]),
            body,
            signature,
        }
    }

    /// Aborts the transaction unless the payer's receipt key signed this record for this contract.
    pub fn verify(&self, env: &Env, context: &BytesN<32>, key: &BytesN<32>) {
        let mut message = Bytes::from_slice(env, RECEIPT_DOMAIN);
        message.extend_from_array(&context.to_array());
        message.extend_from_array(&self.body);
        let signature = BytesN::from_array(env, &self.signature);
        env.crypto().ed25519_verify(key, &message, &signature);
    }
}

/// Binds a signature to one network, one contract and one token.
pub fn context(env: &Env, token: &Address) -> BytesN<32> {
    let mut preimage = Bytes::from_slice(env, CONTEXT_DOMAIN);
    preimage.extend_from_array(&env.ledger().network_id().to_array());
    preimage.append(&env.current_contract_address().to_xdr(env));
    preimage.append(&token.to_xdr(env));
    env.crypto().sha256(&preimage).into()
}

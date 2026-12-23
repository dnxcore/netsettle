//! The JavaScript agents and the contract must agree on every signed byte. Both check this vector.

mod common;

use netsettle::{
    receipt::{context, Receipt},
    NetSettle,
};
use serde_json::Value;
use soroban_sdk::{testutils::Ledger as _, Address, Bytes, BytesN, Env};

fn hex(value: &Value) -> Vec<u8> {
    let text = value.as_str().unwrap();
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).unwrap())
        .collect()
}

#[test]
fn accepts_the_receipt_the_javascript_client_signs() {
    let vector: Value = serde_json::from_str(include_str!("../../../test/vector.json")).unwrap();
    let text = |name: &str| vector[name].as_str().unwrap().to_owned();

    let env = Env::default();
    let passphrase = Bytes::from_slice(&env, text("network").as_bytes());
    env.ledger()
        .set_network_id(env.crypto().sha256(&passphrase).to_array());
    let contract = Address::from_str(&env, &text("contract"));
    let token = Address::from_str(&env, &text("token"));
    let asset = env.register_stellar_asset_contract_v2(contract.clone());
    let vault = env.deployer().upload_contract_wasm(common::VAULT_WASM);
    env.register_at(
        &contract,
        NetSettle,
        (asset.address(), vault, common::DELAY),
    );

    let ctx = env.as_contract(&contract, || context(&env, &token));
    assert_eq!(ctx.to_array().to_vec(), hex(&vector["context"]));

    let record = Bytes::from_slice(&env, &hex(&vector["record"]));
    let receipt = Receipt::read(&record, 0);
    assert_eq!((receipt.payer, receipt.payee), (1, 0));
    assert_eq!((receipt.seq, receipt.total), (7, 49_000));
    let key: [u8; 32] = hex(&vector["publicKey"]).try_into().unwrap();
    // Panics if the signature does not verify.
    receipt.verify(&env, &ctx, &BytesN::from_array(&env, &key));
}

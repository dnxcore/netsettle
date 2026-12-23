//! One member's collateral. The vault only holds tokens; every rule about who may move them lives in
//! the NetSettle contract that deployed it, which is the sole caller it obeys.
#![no_std]
use soroban_sdk::{contract, contractimpl, contracttype, token, Address, Env};

#[contracttype]
enum Key {
    Clearing,
}

#[contract]
pub struct Vault;

#[contractimpl]
impl Vault {
    pub fn __constructor(env: Env, clearing: Address) {
        env.storage().instance().set(&Key::Clearing, &clearing);
    }

    /// Moves `amount` of `token` out of this vault. Only the NetSettle contract can call it.
    pub fn pay(env: Env, token: Address, to: Address, amount: i128) {
        // The constructor always sets the key, and there is no other way to create this contract.
        let clearing: Address = env.storage().instance().get(&Key::Clearing).unwrap();
        clearing.require_auth();
        token::Client::new(&env, &token).transfer(&env.current_contract_address(), &to, &amount);
    }
}

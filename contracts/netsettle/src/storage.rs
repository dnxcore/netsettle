//! Ledger entries and their lifetimes.

use crate::Error;
use soroban_sdk::{contracttype, Address, BytesN, Env};

/// About 120 days at one ledger every five seconds.
pub const EXTEND_TO: u32 = 2_073_600;
/// Extend only once an entry has less than about 110 days left, so rent is paid rarely.
pub const THRESHOLD: u32 = 1_900_800;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub token: Address,
    pub vault_wasm: BytesN<32>,
    /// Ledgers a payer must wait between asking to unlock collateral and unlocking it.
    pub unlock_delay: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Member {
    /// Owns the collateral: deposits, locks, unlocks and withdraws.
    pub wallet: Address,
    /// Ed25519 key that signs receipts. It can spend only what the wallet has locked.
    pub key: BytesN<32>,
    /// Contract that holds this member's collateral.
    pub vault: Address,
    /// Sum of this member's locks. The vault balance never drops below it.
    pub locked: i128,
}

/// Credit from one payer to one payee.
#[contracttype]
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Line {
    /// Collateral reserved for this payee and not yet paid out.
    pub locked: i128,
    /// Sequence number of the last settled receipt.
    pub settled_seq: u32,
    /// Cumulative amount of the last settled receipt.
    pub settled_total: u64,
    /// Ledger from which the payer may unlock, or 0 if it has not asked.
    pub unlock_at: u32,
}

#[contracttype]
#[derive(Clone)]
enum Key {
    Config,
    Count,
    Member(u32),
    Wallet(Address),
    Line(u32, u32),
}

fn bump(env: &Env, key: &Key) {
    env.storage()
        .persistent()
        .extend_ttl(key, THRESHOLD, EXTEND_TO);
}

pub fn extend_instance(env: &Env) {
    env.storage().instance().extend_ttl(THRESHOLD, EXTEND_TO);
}

pub fn set_config(env: &Env, config: &Config) {
    env.storage().instance().set(&Key::Config, config);
}

pub fn config(env: &Env) -> Config {
    // The constructor always stores it.
    env.storage().instance().get(&Key::Config).unwrap()
}

pub fn count(env: &Env) -> u32 {
    env.storage().instance().get(&Key::Count).unwrap_or(0)
}

pub fn id_of(env: &Env, wallet: &Address) -> Option<u32> {
    env.storage().persistent().get(&Key::Wallet(wallet.clone()))
}

pub fn add_member(env: &Env, id: u32, member: &Member) {
    env.storage().instance().set(&Key::Count, &(id + 1));
    let wallet = Key::Wallet(member.wallet.clone());
    env.storage().persistent().set(&wallet, &id);
    bump(env, &wallet);
    set_member(env, id, member);
}

pub fn member(env: &Env, id: u32) -> Result<Member, Error> {
    env.storage()
        .persistent()
        .get(&Key::Member(id))
        .ok_or(Error::UnknownMember)
}

pub fn set_member(env: &Env, id: u32, member: &Member) {
    let key = Key::Member(id);
    env.storage().persistent().set(&key, member);
    bump(env, &key);
}

pub fn line(env: &Env, payer: u32, payee: u32) -> Line {
    env.storage()
        .persistent()
        .get(&Key::Line(payer, payee))
        .unwrap_or_default()
}

pub fn set_line(env: &Env, payer: u32, payee: u32, line: &Line) {
    let key = Key::Line(payer, payee);
    env.storage().persistent().set(&key, line);
    bump(env, &key);
}

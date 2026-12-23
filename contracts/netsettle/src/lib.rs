//! NetSettle: members lock collateral for the counterparties they buy from, hand them signed
//! receipts off chain, and anyone can settle any set of receipts in one transaction, moving only the
//! net differences between members.
//!
//! The invariant behind it: each member's vault holds at least the sum of that member's locks, and a
//! receipt can only be settled out of the lock for its payee. Netting never makes a member pay more
//! than the receipts in the batch, so every batch of valid, locked receipts can be paid, no matter
//! which receipts the submitter leaves out.
#![no_std]
pub mod netting;
pub mod receipt;
mod storage;

use receipt::{Receipt, RECORD};
pub use storage::{Config, Line, Member, EXTEND_TO, THRESHOLD};

use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype, token,
    Address, Bytes, BytesN, ContractExecutable, Env, Executable, MuxedAddress, Vec,
};

/// Most receipts one `settle` accepts. See `tests/limits.rs` for the measured cost.
pub const MAX_RECEIPTS: u32 = 400;
/// Most distinct members one `settle` accepts. The contract has no limit on members joining.
pub const MAX_BATCH_MEMBERS: usize = 32;
/// Most distinct payer-to-payee pairs one `settle` accepts.
pub const MAX_BATCH_PAIRS: u32 = 64;

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    /// The token is not a Stellar Asset Contract, or the unlock delay is zero.
    Config = 1,
    UnknownMember = 2,
    AlreadyMember = 3,
    /// An amount was zero or negative.
    Amount = 4,
    /// The vault does not hold enough unlocked collateral.
    InsufficientFree = 5,
    /// The batch is not in (payer, payee, seq) order, or a member pays itself.
    Format = 6,
    /// The batch is empty, ragged, or over a limit.
    Size = 7,
    /// A receipt is not newer than what is already settled or listed before it.
    Stale = 8,
    /// A receipt claims more than the payer locked for that payee.
    Unbacked = 9,
    UnlockNotRequested = 10,
    UnlockNotReady = 11,
}

/// One net movement of collateral from a debtor's vault to a creditor's vault.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Transfer {
    pub from: u32,
    pub to: u32,
    pub amount: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Summary {
    /// Receipts whose signatures were verified.
    pub receipts: u32,
    /// Paid calls those receipts cover that were not settled before.
    pub calls: u32,
    /// What the calls cost before netting.
    pub gross: i128,
    /// What actually moved.
    pub transfers: Vec<Transfer>,
}

#[contractevent(topics = ["joined"])]
pub struct Joined {
    #[topic]
    pub id: u32,
    pub member: Member,
}

#[contractevent(topics = ["line"])]
pub struct LineChanged {
    #[topic]
    pub payer: u32,
    #[topic]
    pub payee: u32,
    pub line: Line,
}

#[contractevent(topics = ["settled"], data_format = "single-value")]
pub struct Settled {
    pub summary: Summary,
}

#[contractclient(name = "VaultClient")]
pub trait VaultInterface {
    fn pay(env: Env, token: Address, to: Address, amount: i128);
}

#[contract]
pub struct NetSettle;

#[contractimpl]
impl NetSettle {
    /// Fixes the token, the vault code and the unlock delay. There is no admin and no upgrade.
    pub fn __constructor(
        env: Env,
        token: Address,
        vault_wasm: BytesN<32>,
        unlock_delay: u32,
    ) -> Result<(), Error> {
        if unlock_delay == 0 || !matches!(token.executable(), Some(Executable::StellarAsset)) {
            return Err(Error::Config);
        }
        storage::set_config(
            &env,
            &Config {
                token,
                vault_wasm,
                unlock_delay,
            },
        );
        storage::extend_instance(&env);
        Ok(())
    }

    /// Adds a member and deploys the vault that will hold its collateral. Anyone may join: joining
    /// gives no claim on anyone, because only a member's own key can sign away its collateral.
    pub fn join(env: Env, wallet: Address, key: BytesN<32>) -> Result<u32, Error> {
        wallet.require_auth();
        if storage::id_of(&env, &wallet).is_some() {
            return Err(Error::AlreadyMember);
        }
        let id = storage::count(&env);
        // Receipts carry member ids as u16.
        if id > u32::from(u16::MAX) {
            return Err(Error::Size);
        }
        let config = storage::config(&env);
        let mut salt = [0u8; 32];
        salt[28..].copy_from_slice(&id.to_be_bytes());
        let vault = env
            .deployer()
            .with_current_contract(BytesN::from_array(&env, &salt))
            .deploy_contract(
                ContractExecutable::Wasm(config.vault_wasm),
                (env.current_contract_address(),),
            );
        env.deployer()
            .extend_ttl(vault.clone(), THRESHOLD, EXTEND_TO);
        let member = Member {
            wallet,
            key,
            vault,
            locked: 0,
        };
        storage::add_member(&env, id, &member);
        storage::extend_instance(&env);
        Joined { id, member }.publish(&env);
        Ok(id)
    }

    /// Moves collateral from the member's wallet into its vault.
    pub fn deposit(env: Env, id: u32, amount: i128) -> Result<(), Error> {
        let member = storage::member(&env, id)?;
        member.wallet.require_auth();
        if amount <= 0 {
            return Err(Error::Amount);
        }
        let config = storage::config(&env);
        token::Client::new(&env, &config.token).transfer(
            &member.wallet,
            MuxedAddress::from(member.vault),
            &amount,
        );
        storage::extend_instance(&env);
        Ok(())
    }

    /// Reserves `amount` more of the payer's free collateral for one payee, and cancels any pending
    /// unlock. A payee that serves only within the lock is certain to be paid.
    pub fn lock(env: Env, payer: u32, payee: u32, amount: i128) -> Result<Line, Error> {
        let mut member = storage::member(&env, payer)?;
        member.wallet.require_auth();
        storage::member(&env, payee)?;
        if payer == payee {
            return Err(Error::Format);
        }
        if amount <= 0 {
            return Err(Error::Amount);
        }
        if amount > Self::free(env.clone(), payer)? {
            return Err(Error::InsufficientFree);
        }
        member.locked += amount;
        storage::set_member(&env, payer, &member);
        let mut line = storage::line(&env, payer, payee);
        line.locked += amount;
        line.unlock_at = 0;
        Ok(save_line(&env, payer, payee, line))
    }

    /// Starts the clock on releasing a lock. The payee has until then to settle what it holds.
    pub fn request_unlock(env: Env, payer: u32, payee: u32) -> Result<Line, Error> {
        storage::member(&env, payer)?.wallet.require_auth();
        let mut line = storage::line(&env, payer, payee);
        if line.locked == 0 {
            return Err(Error::Amount);
        }
        // Asking again must not move an earlier deadline.
        if line.unlock_at == 0 {
            line.unlock_at = env.ledger().sequence() + storage::config(&env).unlock_delay;
        }
        Ok(save_line(&env, payer, payee, line))
    }

    /// Returns what is left of a lock to the payer's free collateral once the delay has passed.
    pub fn unlock(env: Env, payer: u32, payee: u32) -> Result<Line, Error> {
        let mut member = storage::member(&env, payer)?;
        member.wallet.require_auth();
        let mut line = storage::line(&env, payer, payee);
        if line.unlock_at == 0 {
            return Err(Error::UnlockNotRequested);
        }
        if env.ledger().sequence() < line.unlock_at {
            return Err(Error::UnlockNotReady);
        }
        member.locked -= line.locked;
        storage::set_member(&env, payer, &member);
        line.locked = 0;
        line.unlock_at = 0;
        Ok(save_line(&env, payer, payee, line))
    }

    /// Sends unlocked collateral back to the member's wallet. It needs no delay: nobody has a claim
    /// on collateral that was never locked.
    pub fn withdraw(env: Env, id: u32, amount: i128) -> Result<(), Error> {
        let member = storage::member(&env, id)?;
        member.wallet.require_auth();
        if amount <= 0 {
            return Err(Error::Amount);
        }
        if amount > Self::free(env.clone(), id)? {
            return Err(Error::InsufficientFree);
        }
        let config = storage::config(&env);
        VaultClient::new(&env, &member.vault).pay(&config.token, &member.wallet, &amount);
        storage::extend_instance(&env);
        Ok(())
    }

    /// Verifies every receipt in `wire`, nets what is new and moves only the differences. Anyone may
    /// call it: the payers' signatures are the whole authority. Any invalid receipt reverts it all.
    ///
    /// `wire` is a run of 112-byte records (see [`receipt`]) sorted by (payer, payee, seq). One
    /// record per pair, the newest, is enough; older ones are accepted and verified too.
    pub fn settle(env: Env, wire: Bytes) -> Result<Summary, Error> {
        if !wire.len().is_multiple_of(RECORD)
            || wire.is_empty()
            || wire.len() / RECORD > MAX_RECEIPTS
        {
            return Err(Error::Size);
        }
        let receipts = wire.len() / RECORD;
        let config = storage::config(&env);
        let context = receipt::context(&env, &config.token);

        let mut book = Book::new();
        let mut calls = 0u32;
        let mut gross = 0i128;
        let mut pairs = 0u32;
        let mut index = 0;
        while index < receipts {
            let first = Receipt::read(&wire, index);
            let (payer, payee) = (first.payer, first.payee);
            if payer == payee {
                return Err(Error::Format);
            }
            pairs += 1;
            if pairs > MAX_BATCH_PAIRS {
                return Err(Error::Size);
            }
            let debtor = book.slot(&env, payer)?;
            let creditor = book.slot(&env, payee)?;
            let key = book.member(debtor).key.clone();

            // Check this pair's run of receipts, each newer than the one before.
            let mut line = storage::line(&env, payer, payee);
            let (mut seq, mut total) = (line.settled_seq, line.settled_total);
            let mut next = first;
            loop {
                if next.seq <= seq || next.total <= total {
                    return Err(Error::Stale);
                }
                next.verify(&env, &context, &key);
                seq = next.seq;
                total = next.total;
                index += 1;
                if index == receipts {
                    break;
                }
                next = Receipt::read(&wire, index);
                if (next.payer, next.payee) != (payer, payee) {
                    // Strictly increasing pairs, so a pair cannot appear twice.
                    if (next.payer, next.payee) < (payer, payee) {
                        return Err(Error::Format);
                    }
                    break;
                }
            }

            let owed = i128::from(total - line.settled_total);
            if owed > line.locked {
                return Err(Error::Unbacked);
            }
            calls = calls.saturating_add(seq - line.settled_seq);
            gross += owed;
            line.locked -= owed;
            line.settled_seq = seq;
            line.settled_total = total;
            // No `line` event here: one per pair would not fit the event limit at scale.
            storage::set_line(&env, payer, payee, &line);
            book.owe(debtor, creditor, owed);
        }

        let transfers = book.settle(&env, &config.token);
        storage::extend_instance(&env);
        let summary = Summary {
            receipts,
            calls,
            gross,
            transfers,
        };
        Settled {
            summary: summary.clone(),
        }
        .publish(&env);
        Ok(summary)
    }

    pub fn config(env: Env) -> Config {
        storage::config(&env)
    }

    /// Number of members. Ids run from 0 to one less than this.
    pub fn count(env: Env) -> u32 {
        storage::count(&env)
    }

    pub fn member(env: Env, id: u32) -> Result<Member, Error> {
        storage::member(&env, id)
    }

    pub fn id_of(env: Env, wallet: Address) -> Option<u32> {
        storage::id_of(&env, &wallet)
    }

    pub fn line(env: Env, payer: u32, payee: u32) -> Line {
        storage::line(&env, payer, payee)
    }

    /// Collateral the member can lock or withdraw now.
    pub fn free(env: Env, id: u32) -> Result<i128, Error> {
        let member = storage::member(&env, id)?;
        let config = storage::config(&env);
        Ok(token::Client::new(&env, &config.token).balance(&member.vault) - member.locked)
    }
}

fn save_line(env: &Env, payer: u32, payee: u32, line: Line) -> Line {
    storage::set_line(env, payer, payee, &line);
    storage::extend_instance(env);
    LineChanged {
        payer,
        payee,
        line: line.clone(),
    }
    .publish(env);
    line
}

/// The members one batch touches, with their running net positions.
struct Book {
    len: usize,
    ids: [u32; MAX_BATCH_MEMBERS],
    members: [Option<Member>; MAX_BATCH_MEMBERS],
    positions: [i128; MAX_BATCH_MEMBERS],
}

impl Book {
    fn new() -> Self {
        Book {
            len: 0,
            ids: [0; MAX_BATCH_MEMBERS],
            members: [const { None }; MAX_BATCH_MEMBERS],
            positions: [0; MAX_BATCH_MEMBERS],
        }
    }

    fn slot(&mut self, env: &Env, id: u32) -> Result<usize, Error> {
        if let Some(slot) = self.ids[..self.len].iter().position(|&known| known == id) {
            return Ok(slot);
        }
        if self.len == MAX_BATCH_MEMBERS {
            return Err(Error::Size);
        }
        let slot = self.len;
        self.ids[slot] = id;
        self.members[slot] = Some(storage::member(env, id)?);
        self.len += 1;
        Ok(slot)
    }

    fn member(&self, slot: usize) -> &Member {
        // `slot` came from `Book::slot`, which filled it.
        self.members[slot].as_ref().unwrap()
    }

    fn owe(&mut self, debtor: usize, creditor: usize, amount: i128) {
        self.positions[debtor] -= amount;
        self.positions[creditor] += amount;
        if let Some(member) = self.members[debtor].as_mut() {
            member.locked -= amount;
        }
    }

    /// Stores the reduced locks, then moves the net differences from vault to vault.
    fn settle(&mut self, env: &Env, token: &Address) -> Vec<Transfer> {
        for slot in 0..self.len {
            storage::set_member(env, self.ids[slot], self.member(slot));
        }
        let mut transfers = Vec::new(env);
        let (ids, members) = (&self.ids, &self.members);
        // Every position below `len` belongs to a filled slot.
        let vault = |slot: usize| members[slot].as_ref().unwrap().vault.clone();
        netting::net(&mut self.positions[..self.len], |step| {
            VaultClient::new(env, &vault(step.from)).pay(token, &vault(step.to), &step.amount);
            transfers.push_back(Transfer {
                from: ids[step.from],
                to: ids[step.to],
                amount: step.amount,
            });
        });
        transfers
    }
}

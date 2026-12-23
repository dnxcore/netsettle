//! Joining, locking, unlocking and withdrawing.

mod common;

use common::{Net, DELAY, FUNDS};
use netsettle::{Error, VaultClient};
use soroban_sdk::{testutils::Address as _, Address, BytesN};

#[test]
fn join_gives_each_member_its_own_vault() {
    let net = Net::new(5);
    assert_eq!(net.client.count(), 5);
    for (i, member) in net.members.iter().enumerate() {
        assert_eq!(member.id, i as u32);
        assert_eq!(net.client.id_of(&member.wallet), Some(member.id));
    }
    assert_ne!(net.members[0].vault, net.members[1].vault);
    let key = BytesN::from_array(&net.env, &[1; 32]);
    assert_eq!(
        net.client.try_join(&net.members[0].wallet, &key),
        Err(Ok(Error::AlreadyMember))
    );
}

#[test]
fn every_change_to_collateral_needs_the_owners_signature() {
    let net = Net::new(2);
    let owner = net.members[0].wallet.clone();
    net.client.deposit(&0, &500);
    assert_eq!(net.env.auths()[0].0, owner);
    net.client.lock(&0, &1, &200);
    assert_eq!(net.env.auths()[0].0, owner);
    net.client.request_unlock(&0, &1);
    assert_eq!(net.env.auths()[0].0, owner);
    net.client.withdraw(&0, &100);
    assert_eq!(net.env.auths()[0].0, owner);

    // Without a signature, none of them go through.
    net.env.set_auths(&[]);
    assert!(net.client.try_withdraw(&0, &1).is_err());
    assert!(net.client.try_lock(&0, &1, &1).is_err());
    assert!(net.client.try_request_unlock(&0, &1).is_err());
    assert!(net.client.try_deposit(&0, &1).is_err());
}

#[test]
fn a_vault_obeys_only_the_clearing_contract() {
    let net = Net::new(1);
    net.client.deposit(&0, &500);
    let vault = VaultClient::new(&net.env, &net.members[0].vault);
    let thief = Address::generate(&net.env);
    net.env.set_auths(&[]);
    assert!(vault.try_pay(&net.token.address, &thief, &500).is_err());
    assert_eq!(net.balance(0), 500);
}

#[test]
fn the_same_collateral_cannot_back_two_payees() {
    let net = Net::new(3);
    net.client.deposit(&0, &300);
    net.client.lock(&0, &1, &200);
    assert_eq!(
        net.client.try_lock(&0, &2, &101),
        Err(Ok(Error::InsufficientFree))
    );
    net.client.lock(&0, &2, &100);
    assert_eq!(net.client.free(&0), 0);
    assert_eq!(net.client.member(&0).locked, 300);
}

#[test]
fn locked_collateral_cannot_be_withdrawn() {
    let net = Net::new(2);
    net.client.deposit(&0, &500);
    net.client.lock(&0, &1, &400);
    assert_eq!(
        net.client.try_withdraw(&0, &101),
        Err(Ok(Error::InsufficientFree))
    );
    net.client.withdraw(&0, &100);
    assert_eq!(net.balance(0), 400);
    assert_eq!(net.token.balance(&net.members[0].wallet), FUNDS - 400);
}

#[test]
fn unlocking_waits_for_the_delay() {
    let net = Net::new(2);
    net.back(0, 1, 400);
    assert_eq!(
        net.client.try_unlock(&0, &1),
        Err(Ok(Error::UnlockNotRequested))
    );
    let asked = net.client.request_unlock(&0, &1);
    net.advance(10);
    // Asking again does not move the deadline.
    assert_eq!(net.client.request_unlock(&0, &1).unlock_at, asked.unlock_at);
    net.advance(DELAY - 11);
    assert_eq!(
        net.client.try_unlock(&0, &1),
        Err(Ok(Error::UnlockNotReady))
    );
    net.advance(1);
    assert_eq!(net.client.unlock(&0, &1).locked, 0);
    assert_eq!(net.client.free(&0), 400);
    net.client.withdraw(&0, &400);
    assert_eq!(net.balance(0), 0);
}

#[test]
fn locking_more_cancels_a_pending_unlock() {
    let net = Net::new(2);
    net.client.deposit(&0, &500);
    net.client.lock(&0, &1, &400);
    net.client.request_unlock(&0, &1);
    assert_eq!(net.client.lock(&0, &1, &100).unlock_at, 0);
}

#[test]
fn bad_amounts_and_members_are_refused() {
    let net = Net::new(2);
    assert_eq!(net.client.try_deposit(&0, &0), Err(Ok(Error::Amount)));
    assert_eq!(net.client.try_withdraw(&0, &-1), Err(Ok(Error::Amount)));
    assert_eq!(net.client.try_lock(&0, &0, &1), Err(Ok(Error::Format)));
    assert_eq!(
        net.client.try_lock(&0, &9, &1),
        Err(Ok(Error::UnknownMember))
    );
    assert_eq!(
        net.client.try_request_unlock(&0, &1),
        Err(Ok(Error::Amount))
    );
}

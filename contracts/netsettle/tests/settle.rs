//! Settlement: verification, netting, replay, and the ways a member could try to cheat.

mod common;

use common::{body, sign, Net, DELAY};
use netsettle::{Error, Transfer, MAX_RECEIPTS};
use soroban_sdk::{vec, Bytes};

/// Fifty calls in each of the six directions, one receipt per call.
fn three_hundred(net: &Net) -> Vec<Vec<u8>> {
    let prices = [[0, 4, 7], [3, 0, 6], [2, 1, 0]];
    let mut records = Vec::new();
    for payer in 0..3 {
        for payee in 0..3 {
            if payer != payee {
                let price: u64 = prices[payer as usize][payee as usize];
                records.extend(
                    (1..=50).map(|seq| net.receipt(payer, payee, seq, price * u64::from(seq))),
                );
            }
        }
    }
    records
}

fn funded(n: u32) -> Net {
    let net = Net::new(n);
    for payer in 0..n {
        for payee in 0..n {
            if payer != payee {
                net.back(payer, payee, 1_000);
            }
        }
    }
    net
}

#[test]
fn three_hundred_calls_become_two_transfers() {
    let net = funded(3);
    let before: Vec<i128> = (0..3).map(|i| net.balance(i)).collect();
    let summary = net.settle(&three_hundred(&net));
    assert_eq!(
        (summary.receipts, summary.calls, summary.gross),
        (300, 300, 1_150)
    );
    assert_eq!(
        summary.transfers,
        vec![
            &net.env,
            Transfer {
                from: 0,
                to: 2,
                amount: 300
            },
            Transfer {
                from: 1,
                to: 2,
                amount: 200
            },
        ]
    );
    let after: Vec<i128> = (0..3)
        .map(|i| net.balance(i) - before[i as usize])
        .collect();
    assert_eq!(after, [-300, -200, 500]);
    // Each lock paid its gross amount out; what netting saved is now free collateral.
    assert_eq!(net.client.line(&0, &1).locked, 1_000 - 200);
    // C locked 2,000, paid out 150 gross and netted it against 650 coming in.
    assert_eq!(net.client.free(&2), 650);
}

#[test]
fn the_newest_receipt_of_each_pair_is_enough() {
    let net = funded(3);
    let newest: Vec<_> = three_hundred(&net)
        .chunks(50)
        .map(|c| c[49].clone())
        .collect();
    let summary = net.settle(&newest);
    assert_eq!(
        (summary.receipts, summary.calls, summary.gross),
        (6, 300, 1_150)
    );
    assert_eq!(summary.transfers.len(), 2);
}

#[test]
fn settlement_needs_no_signature_but_the_receipts() {
    let net = funded(2);
    let record = net.receipt(0, 1, 1, 25);
    net.env.set_auths(&[]);
    assert_eq!(net.settle(&[record]).gross, 25);
    assert!(net.env.auths().is_empty());
}

#[test]
fn a_receipt_cannot_be_settled_twice() {
    let net = funded(2);
    let (first, second) = (net.receipt(0, 1, 1, 10), net.receipt(0, 1, 2, 30));
    net.settle(std::slice::from_ref(&second));
    assert_eq!(
        net.settle_error(std::slice::from_ref(&second)),
        Error::Stale
    );
    // Nor can an older one be slipped in afterwards.
    assert_eq!(net.settle_error(&[first]), Error::Stale);
    assert_eq!(net.settle_error(&[second.clone(), second]), Error::Stale);
}

#[test]
fn a_later_receipt_pays_only_what_is_new() {
    let net = funded(2);
    net.settle(&[net.receipt(0, 1, 3, 30)]);
    let summary = net.settle(&[net.receipt(0, 1, 5, 50)]);
    assert_eq!((summary.calls, summary.gross), (2, 20));
    assert_eq!(net.balance(1), 1_000 + 50);
}

#[test]
fn a_payee_that_stays_within_the_lock_is_certain_to_be_paid() {
    // Member 0 owes 1 exactly what it locked, and 1 owes 0 almost as much.
    let net = Net::new(2);
    net.back(0, 1, 100);
    net.back(1, 0, 100);
    let (to_one, to_zero) = (net.receipt(0, 1, 1, 100), net.receipt(1, 0, 1, 90));
    // Member 1 settles only the receipt in its favour: it still goes through, gross.
    assert_eq!(net.settle(std::slice::from_ref(&to_one)).gross, 100);
    assert_eq!((net.balance(0), net.balance(1)), (0, 200));
    // Member 1 cannot run off with it: its own lock still backs what it owes.
    assert_eq!(
        net.client.try_withdraw(&1, &101),
        Err(Ok(Error::InsufficientFree))
    );
    assert_eq!(net.settle(&[to_zero]).gross, 90);
    assert_eq!((net.balance(0), net.balance(1)), (90, 110));
}

#[test]
fn a_receipt_beyond_the_lock_is_refused_and_moves_nothing() {
    let net = funded(2);
    let good = net.receipt(0, 1, 1, 10);
    let over = net.receipt(1, 0, 1, 1_001);
    assert_eq!(net.settle_error(&[good, over]), Error::Unbacked);
    assert_eq!((net.balance(0), net.balance(1)), (1_000, 1_000));
    assert_eq!(net.client.line(&0, &1).settled_seq, 0);
}

#[test]
fn a_withdrawal_cannot_race_a_settlement() {
    let net = funded(2);
    let record = net.receipt(0, 1, 4, 400);
    net.client.request_unlock(&0, &1);
    net.advance(DELAY - 1);
    // Still locked, so the payee can settle right up to the deadline.
    assert_eq!(
        net.client.try_withdraw(&0, &1),
        Err(Ok(Error::InsufficientFree))
    );
    net.settle(&[record]);
    net.advance(1);
    net.client.unlock(&0, &1);
    net.client.withdraw(&0, &600);
    assert_eq!((net.balance(0), net.balance(1)), (0, 1_400));
}

#[test]
fn a_payee_that_sleeps_past_the_delay_loses_the_guarantee() {
    let net = funded(2);
    let record = net.receipt(0, 1, 4, 400);
    net.client.request_unlock(&0, &1);
    net.advance(DELAY);
    net.client.unlock(&0, &1);
    assert_eq!(net.settle_error(&[record]), Error::Unbacked);
}

#[test]
#[should_panic(expected = "failed ED25519 verification")]
fn a_changed_amount_fails_verification() {
    let net = funded(2);
    let mut record = net.receipt(0, 1, 1, 10);
    record[15] += 1; // low byte of the total
    net.settle(&[record]);
}

#[test]
#[should_panic(expected = "failed ED25519 verification")]
fn a_payee_cannot_sign_for_its_payer() {
    let net = funded(2);
    let forged = sign(&net.context(), &net.members[1].key, body(0, 1, 1, 10));
    net.settle(&[forged]);
}

#[test]
#[should_panic(expected = "failed ED25519 verification")]
fn a_receipt_is_worthless_on_another_deployment() {
    let net = funded(2);
    let other = funded(2);
    // Same keys and ids on both, but a different contract address is signed over.
    let record = sign(&[9; 32], &net.members[0].key, body(0, 1, 1, 10));
    other.settle(&[record]);
}

#[test]
fn malformed_batches_are_refused() {
    let net = funded(3);
    let (a, b) = (net.receipt(0, 1, 1, 10), net.receipt(1, 0, 1, 10));
    assert_eq!(net.settle_error(&[b.clone(), a.clone()]), Error::Format);
    assert_eq!(net.settle_error(&[a.clone(), b, a.clone()]), Error::Format);
    let own = sign(&net.context(), &net.members[0].key, body(0, 0, 1, 10));
    assert_eq!(net.settle_error(&[own]), Error::Format);
    let stranger = sign(&net.context(), &net.members[0].key, body(0, 7, 1, 10));
    assert_eq!(net.settle_error(&[stranger]), Error::UnknownMember);
    assert_eq!(net.settle_error(&[]), Error::Size);
    assert_eq!(net.settle_error(&[a[..111].to_vec()]), Error::Size);
    let too_many = std::vec![a; MAX_RECEIPTS as usize + 1];
    assert_eq!(net.settle_error(&too_many), Error::Size);
    let ragged = Bytes::from_slice(&net.env, &[0; 113]);
    assert_eq!(net.client.try_settle(&ragged), Err(Ok(Error::Size)));
}

#[test]
fn eight_members_net_down_to_at_most_seven_transfers() {
    let net = funded(8);
    let mut records = Vec::new();
    let mut expected = [0i128; 8];
    for payer in 0..8u32 {
        for payee in [(payer + 1) % 8, (payer + 3) % 8] {
            let amount = u64::from(payer * 37 + payee * 11 + 5);
            records.push((payer, payee, net.receipt(payer, payee, 1, amount)));
            expected[payer as usize] -= i128::from(amount);
            expected[payee as usize] += i128::from(amount);
        }
    }
    records.sort_by_key(|r| (r.0, r.1));
    let before: Vec<i128> = (0..8).map(|i| net.balance(i)).collect();
    let summary = net.settle(&records.into_iter().map(|r| r.2).collect::<Vec<_>>());
    assert!(summary.transfers.len() <= 7);
    for i in 0..8 {
        assert_eq!(net.balance(i) - before[i as usize], expected[i as usize]);
    }
}

#[test]
fn a_cycle_of_equal_debts_moves_nothing() {
    let net = funded(3);
    let records = [
        net.receipt(0, 1, 1, 70),
        net.receipt(1, 2, 1, 70),
        net.receipt(2, 0, 1, 70),
    ];
    let summary = net.settle(&records);
    assert_eq!((summary.gross, summary.transfers.len()), (210, 0));
    assert_eq!(net.client.line(&0, &1).settled_total, 70);
}

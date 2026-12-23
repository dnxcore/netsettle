//! Meters the real Wasm in the local Soroban host and checks the largest batches the contract
//! accepts against testnet's per-transaction limits (read from the network on 23 December 2026).
//! `cargo test -- --nocapture limits` prints the figures.

mod common;

use common::Net;

const NETSETTLE_WASM: &[u8] = include_bytes!("../../target/wasm32v1-none/release/netsettle.wasm");

const CPU: i64 = 400_000_000;
const MEMORY: i64 = 41_943_040;
const FOOTPRINT: u32 = 400;
const WRITES: u32 = 200;
const WRITE_BYTES: u32 = 132_096;
const EVENT_BYTES: u32 = 16_384;
const TX_BYTES: u32 = 132_096;

/// Settles `records` receipts for each of `pairs` and reports what the call used.
fn measure(name: &str, members: u32, pairs: &[(u32, u32)], records: u32) {
    let net = Net::with_contract(members, Some(NETSETTLE_WASM));
    let mut ordered = pairs.to_vec();
    ordered.sort_unstable();
    let mut wire = Vec::new();
    for (i, &(payer, payee)) in ordered.iter().enumerate() {
        net.back(payer, payee, 10_000);
        for seq in 1..=records {
            // Uneven amounts, so that netting has transfers to make.
            let total = u64::from(seq) * (1 + i as u64 % 5);
            wire.push(net.receipt(payer, payee, seq, total));
        }
    }
    let wire = net.wire(&wire);
    net.env.cost_estimate().budget().reset_unlimited();
    let summary = net.client.settle(&wire);
    let used = net.env.cost_estimate().resources();
    let entries = used.disk_read_entries + used.memory_read_entries + used.write_entries;
    println!(
        "{name}: {} receipts, {members} members, {} pairs, {} transfers | cpu {} / {CPU} | \
         memory {} / {MEMORY} | footprint {entries} / {FOOTPRINT} | writes {} / {WRITES} | \
         write bytes {} / {WRITE_BYTES} | events {} / {EVENT_BYTES} | wire {} bytes",
        summary.receipts,
        pairs.len(),
        summary.transfers.len(),
        used.instructions,
        used.mem_bytes,
        used.write_entries,
        used.write_bytes,
        used.contract_events_size_bytes,
        wire.len(),
    );
    assert!(used.instructions < CPU);
    assert!(used.mem_bytes < MEMORY);
    assert!(entries < FOOTPRINT);
    assert!(used.write_entries < WRITES);
    assert!(used.write_bytes < WRITE_BYTES);
    assert!(used.contract_events_size_bytes < EVENT_BYTES);
    assert!(wire.len() < TX_BYTES);
}

const MESH_OF_THREE: [(u32, u32); 6] = [(0, 1), (0, 2), (1, 0), (1, 2), (2, 0), (2, 1)];

#[test]
fn limits_three_hundred_receipts() {
    measure("three hundred", 3, &MESH_OF_THREE, 50);
}

#[test]
fn limits_most_receipts() {
    measure("most receipts", 3, &MESH_OF_THREE[..4], 100);
}

#[test]
fn limits_most_members_and_pairs() {
    // Every one of 32 members pays two others: 64 pairs.
    let pairs: Vec<(u32, u32)> = (0..32)
        .flat_map(|i| [(i, (i + 1) % 32), (i, (i + 7) % 32)])
        .collect();
    measure("most members and pairs", 32, &pairs, 1);
}

#[test]
fn limits_most_of_everything() {
    let pairs: Vec<(u32, u32)> = (0..32)
        .flat_map(|i| [(i, (i + 1) % 32), (i, (i + 7) % 32)])
        .collect();
    measure("most of everything", 32, &pairs, 6);
}

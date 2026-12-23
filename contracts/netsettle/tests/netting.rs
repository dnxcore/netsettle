//! The netting algorithm on many pseudo-random position sets.

use netsettle::netting::{net, Move};

#[test]
fn every_position_reaches_zero_within_n_minus_one_transfers() {
    let mut state = 0x2545_f491_4f6c_dd1d_u64;
    let mut random = move || {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        state
    };
    for round in 0..5_000 {
        let n = 2 + round % 31;
        let mut positions: Vec<i128> = (0..n).map(|_| (random() % 7) as i128 - 3).collect();
        let sum: i128 = positions.iter().sum();
        positions[0] -= sum;
        let original = positions.clone();
        let mut moves: Vec<Move> = Vec::new();
        net(&mut positions, |step| moves.push(step));
        assert!(positions.iter().all(|&p| p == 0), "{original:?}");
        assert!(moves.len() < n, "{original:?}");
        for step in moves {
            // Nobody pays more than it owed, and nobody receives more than it was owed.
            assert!(step.amount > 0);
            assert!(step.amount <= -original[step.from]);
            assert!(step.amount <= original[step.to]);
        }
    }
}

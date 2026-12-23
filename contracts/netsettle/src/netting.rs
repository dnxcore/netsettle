//! Multilateral netting: turn one position per member into the fewest greedy transfers.

/// A net transfer between two positions, as indexes into the slice given to [`net`].
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Move {
    pub from: usize,
    pub to: usize,
    pub amount: i128,
}

/// Settles `positions` (positive is owed money, negative owes) in place, calling `pay` once per
/// transfer. The positions must sum to zero. Each transfer zeroes at least one position and the last
/// one zeroes two, so `n` members need at most `n - 1` transfers.
pub fn net(positions: &mut [i128], mut pay: impl FnMut(Move)) {
    let mut from = 0;
    let mut to = 0;
    loop {
        while from < positions.len() && positions[from] >= 0 {
            from += 1;
        }
        while to < positions.len() && positions[to] <= 0 {
            to += 1;
        }
        if from == positions.len() || to == positions.len() {
            return;
        }
        let amount = (-positions[from]).min(positions[to]);
        positions[from] += amount;
        positions[to] -= amount;
        pay(Move { from, to, amount });
    }
}

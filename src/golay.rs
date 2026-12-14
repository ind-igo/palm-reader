//! Exact Binary Golay [23, 12, 7] syndrome encoder & 2048-entry LUT decoder.
//!
//! Perfect binary code: every 11-bit syndrome maps uniquely to a bit-error
//! pattern of weight <= 3 (correcting up to 13.0% BER per 23-bit block).

use std::sync::OnceLock;

pub const BLOCK_LEN: usize = 23;
pub const INFO_BITS: usize = 12;
const GOLAY_POLY: u32 = 0xAE3; // x^11 + x^9 + x^7 + x^6 + x^5 + x + 1

pub struct GolayTables {
    /// Column bitmasks of parity-check matrix H = [P^T | I_11] (23 entries, each 11-bit).
    col_masks: [u16; BLOCK_LEN],
    /// Complete 2048-entry syndrome -> 23-bit error bitmask LUT.
    lut: [u32; 2048],
}

static TABLES: OnceLock<GolayTables> = OnceLock::new();

pub fn tables() -> &'static GolayTables {
    TABLES.get_or_init(build_tables)
}

fn build_tables() -> GolayTables {
    // Build systematic P (12 x 11): row i is remainder of x^(22 - i) mod g(x).
    let mut p_rows = [0u16; 12];
    for (i, row) in p_rows.iter_mut().enumerate() {
        let mut rem: u32 = 1 << (22 - i);
        for bit in (11..=22).rev() {
            if (rem & (1 << bit)) != 0 {
                rem ^= GOLAY_POLY << (bit - 11);
            }
        }
        // Reverse bit order so bit r corresponds to row r of P^T (matching our Python reference)
        let mut mask = 0u16;
        for r in 0..11 {
            if ((rem >> (10 - r)) & 1) != 0 {
                mask |= 1 << r;
            }
        }
        *row = mask;
    }

    let mut col_masks = [0u16; BLOCK_LEN];
    col_masks[..12].copy_from_slice(&p_rows);
    for r in 0..11 {
        col_masks[12 + r] = 1 << r;
    }

    let mut lut = [u32::MAX; 2048];
    lut[0] = 0;

    // Weight 1 (23)
    for (i, &si) in col_masks.iter().enumerate() {
        lut[si as usize] = 1u32 << i;
    }
    // Weight 2 (253)
    for i in 0..BLOCK_LEN {
        let si = col_masks[i];
        let ei = 1u32 << i;
        for j in (i + 1)..BLOCK_LEN {
            lut[(si ^ col_masks[j]) as usize] = ei | (1u32 << j);
        }
    }
    // Weight 3 (1771)
    for i in 0..BLOCK_LEN {
        let si = col_masks[i];
        let ei = 1u32 << i;
        for j in (i + 1)..BLOCK_LEN {
            let sij = si ^ col_masks[j];
            let eij = ei | (1u32 << j);
            for k in (j + 1)..BLOCK_LEN {
                lut[(sij ^ col_masks[k]) as usize] = eij | (1u32 << k);
            }
        }
    }

    GolayTables { col_masks, lut }
}

/// Compute 11-bit syndrome for a 23-bit word packed into the low 23 bits of `word`.
#[inline]
pub fn syndrome(word: u32) -> u16 {
    let cols = &tables().col_masks;
    let mut s = 0u16;
    let mut w = word & 0x7F_FFFF;
    while w != 0 {
        let bit = w.trailing_zeros() as usize;
        s ^= cols[bit];
        w &= w - 1;
    }
    s
}

/// Correct up to 3 bit errors in `noisy_word` (low 23 bits) given enrollment `target_syn`.
#[inline]
pub fn correct(noisy_word: u32, target_syn: u16) -> u32 {
    let delta = (syndrome(noisy_word) ^ target_syn) as usize;
    let err = tables().lut[delta];
    (noisy_word ^ err) & 0x7F_FFFF
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn golay_table_is_complete_and_corrects_up_to_3_errors() {
        let t = tables();
        assert!(t.lut.iter().all(|&e| e != u32::MAX));

        let word = 0b101_0110_1100_1011_0101_1101u32;
        let syn = syndrome(word);
        assert_eq!(correct(word, syn), word);

        // Test all weight-1, weight-2, and a sweep of weight-3 errors
        for i in 0..23 {
            assert_eq!(correct(word ^ (1 << i), syn), word);
            for j in (i + 1)..23 {
                assert_eq!(correct(word ^ (1 << i) ^ (1 << j), syn), word);
            }
        }
        for i in (0..23).step_by(3) {
            for j in (i + 1..23).step_by(3) {
                for k in (j + 1..23).step_by(3) {
                    let err = (1 << i) | (1 << j) | (1 << k);
                    assert_eq!(correct(word ^ err, syn), word);
                }
            }
        }
    }
}

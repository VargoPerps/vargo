//! Fixed point math, Q64.64 in u128. shared/math.js mirrors every function here, rounding included.

pub const ONE: u128 = 1 << 64;
pub const BPS: u128 = 10_000;

/// (a x b) >> 64. None on overflow.
#[inline(never)]
pub fn mulq(a: u128, b: u128) -> Option<u128> {
    let (ah, al, bh, bl) = (a >> 64, a & (ONE - 1), b >> 64, b & (ONE - 1));
    let hh = ah.checked_mul(bh)?;
    if hh >> 64 != 0 {
        return None;
    }
    (hh << 64).checked_add(ah * bl)?.checked_add(al * bh)?.checked_add((al * bl) >> 64)
}

/// a / b in Q64.64, for two Q64.64 numbers.
#[inline(never)]
pub fn divq(a: u128, b: u128) -> Option<u128> {
    if b == 0 {
        return None;
    }
    let z = a.leading_zeros();
    if z >= 64 {
        return Some((a << 64) / b);
    }
    let (q, k) = ((a << z) / b, 64 - z);
    if q.leading_zeros() < k {
        return None;
    }
    Some(q << k)
}

const TICK: [u64; 19] = [
    0xfffcb933bd6fb800, 0xfff97272373d4000, 0xfff2e50f5f657000, 0xffe5caca7e10f000, 0xffcb9843d60f7000, 0xff973b41fa98e800,
    0xff2ea16466c9b000, 0xfe5dee046a9a3800, 0xfcbe86c7900bb000, 0xf987a7253ac65800, 0xf3392b0822bb6000, 0xe7159475a2caf000,
    0xd097f3bdfd2f2000, 0xa9f746462d9f8000, 0x70d869a156f31c00, 0x31be135f97ed3200, 0x9aa508b5b85a500, 0x5d6af8dedc582c,
    0x2216e584f5fa,
];

/// 1.0001^(tick / 2) in Q64.64: the square root price at a tick, same constants as the pool program.
#[inline(never)]
pub fn sqrt_at_tick(tick: i32) -> Option<u128> {
    let a = tick.unsigned_abs();
    if a > 443_636 {
        return None;
    }
    let mut r = ONE;
    for (i, m) in TICK.iter().enumerate() {
        if a >> i & 1 == 1 {
            r = mulq(r, *m as u128)?;
        }
    }
    if tick > 0 {
        r = u128::MAX / r;
    }
    Some(r)
}

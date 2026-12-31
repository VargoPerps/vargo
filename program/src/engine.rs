//! Prices, positions, margin, stops and the vault. Every rounding goes against whoever asks.
use crate::{ensure, math::*, state::*, util::*, E, Ov, R};
use pinocchio::AccountView;

/// size (1e-8) x price (1e-8 USD) in one USDC unit
pub const LOT: i128 = 10_000_000_000;
/// size x funding index in one USDC unit
const FS: i128 = 100_000_000_000_000_000_000;
const B: i128 = 10_000;
pub const MAX_SIZE: i64 = 10_000_000_000_000_000;
/// Seconds in a round, seconds before its close when it stops taking orders, seconds after it when it can still settle.
pub const STEP: i64 = 5;
pub const CUTOFF: i64 = 2;
pub const GRACE: i64 = 20;
/// A round crosses at the average of the pool over this many seconds, ending at its exact close.
const CROSS_AVG: i64 = 30;
/// The vault moves its price by 5% at most for skew, in 1e-9.
const MAX_PREMIUM: i128 = 50_000_000;
const ONE9: i128 = 1_000_000_000;

#[inline(never)]
pub fn floor(a: i128, b: i128) -> i128 {
    a.div_euclid(b)
}
#[inline(never)]
pub fn ceil(a: i128, b: i128) -> i128 {
    -(-a).div_euclid(b)
}
#[inline(never)]
pub fn i64_(x: i128) -> R<i64> {
    i64::try_from(x).ok().ov()
}
/// USDC units of a size at a price, rounded up.
#[inline(never)]
pub fn notional(size: i64, price: i64) -> i128 {
    ceil((size as i128).abs() * price as i128, LOT)
}
/// Does a move from s0 to s1 add exposure? Changing side counts.
pub fn grows(s0: i64, s1: i64) -> bool {
    s1.unsigned_abs() > s0.unsigned_abs() || (s0 != 0 && s1 != 0 && (s1 > 0) != (s0 > 0))
}
#[inline(never)]
pub fn moved(s: i64, d: i64) -> R<i64> {
    let x = s.checked_add(d).ov()?;
    ensure(x.unsigned_abs() <= MAX_SIZE as u64, E::Overflow)?;
    Ok(x)
}

// ===================================================================== prices

/// Prices in 1e-8 USD.
#[derive(Clone, Copy)]
pub struct Px {
    pub spot: i64,
    /// time weighted average: what positions are marked at
    pub mark: i64,
    /// enough liquidity in the pool to trust its price
    pub deep: bool,
    /// deep, and the live price is close to its average
    pub ok: bool,
    pub seen: bool,
}
pub type View = [Px; MARKETS];

/// Tick sum of the pool at a moment, from its own observations. None when the history does not go that far.
#[inline(never)]
fn tick_sum(o: &[u8], tick: i32, at: i64) -> Option<i64> {
    let e = |i: usize| (rd32(o, OBS0 + i * OBS) as i64, rd64(o, OBS0 + i * OBS + 4) as i64);
    let mut i = u16::from_le_bytes([o[17], o[18]]) as usize;
    if o[8] == 0 || i >= 100 {
        return None;
    }
    let (mut ts, mut cum) = e(i);
    if at >= ts {
        return Some(cum.wrapping_add(tick as i64 * (at - ts)));
    }
    for _ in 0..99 {
        i = if i == 0 { 99 } else { i - 1 };
        let (pt, pc) = e(i);
        if pt == 0 || pt >= ts {
            return None;
        }
        if pt <= at {
            return Some(pc.wrapping_add((cum.wrapping_sub(pc) as i128 * (at - pt) as i128 / (ts - pt) as i128) as i64));
        }
        (ts, cum) = (pt, pc);
    }
    None
}

/// Square root price averaged over `w` seconds ending at `end`.
#[inline(never)]
fn average(m: &Market, x: &[u8], o: &[u8], end: i64, w: i64) -> R<u128> {
    let tick = rd32(x, 269) as i32;
    let (Some(top), Some(low)) = (tick_sum(o, tick, end), tick_sum(o, tick, end - w)) else {
        return Err(E::Unsettled.into());
    };
    let s = sqrt_at_tick(i32::try_from(top.wrapping_sub(low).div_euclid(w)).ok().ov()?).ov()?;
    Ok(if m.invert == 1 { u128::MAX / s } else { s })
}
/// Square root price (Q64.64, token units) to 1e-8 USD.
#[inline(never)]
fn to_price(s: u128, dec: u8) -> R<i64> {
    let mut p = mulq(s, s).ov()?.checked_mul(100).ov()?;
    let mut i = 0;
    while i < dec {
        p = p.checked_mul(10).ov()?;
        i += 1;
    }
    let p = i64::try_from(p >> 64).ok().ov()?;
    ensure(p > 0, E::Unsettled)?;
    Ok(p)
}
#[inline(never)]
fn near(a: i64, b: i64, band: u16) -> bool {
    (a as i128 - b as i128).abs() * B <= band as i128 * a.min(b) as i128
}

/// accounts: pool, observation
#[inline(never)]
pub fn price(m: &Market, p: &[AccountView], t: i64) -> R<Px> {
    ensure(p.len() == 2 && p[0].address().as_ref() == m.pool && p[1].address().as_ref() == m.obs && p[0].owned_by(&CLMM) && p[1].owned_by(&CLMM), E::MissingPool)?;
    let (x, o) = (bytes(&p[0]), bytes(&p[1]));
    let s = rd128(x, 253);
    ensure(s > 0, E::Unsettled)?;
    let spot = to_price(if m.invert == 1 { u128::MAX / s } else { s }, m.decimals)?;
    // An observation is written 15 seconds after the last one at the earliest. A swap inside that gap is not in the history yet, so
    // the average ends at the last observation: a price moved inside this transaction weighs nothing.
    let last = rd32(o, OBS0 + (u16::from_le_bytes([o[17], o[18]]) as usize).min(99) * OBS) as i64;
    let end = if t - last >= 15 { t } else { last };
    let mark = to_price(average(m, x, o, end, m.twap as i64)?, m.decimals)?;
    let deep = rd128(x, 237) >= m.min_liq.get();
    Ok(Px { spot, mark, deep, ok: deep && near(spot, mark, m.band), seen: true })
}

/// The one price of a round: the pool's average over 30 seconds, ending at the exact close.
#[inline(never)]
pub fn cross_price(m: &Market, p: &[AccountView], close: i64) -> R<i64> {
    to_price(average(m, bytes(&p[0]), bytes(&p[1]), close, CROSS_AVG)?, m.decimals)
}

/// Funding up to now, at the mark that stood until now.
#[inline(never)]
pub fn accrue(m: &mut Market, t: i64) -> R<()> {
    let dt = t - m.fund_at.get();
    if dt > 0 {
        if m.skew.get() != 0 && m.cap.get() > 0 {
            let usd = m.skew.get() as i128 * m.mark.get() as i128 / LOT;
            let part = (usd * 1_000_000 / m.cap.get() as i128).clamp(-1_000_000, 1_000_000);
            m.fund = S::of(m.fund.get() + m.mark.get() as i128 * part * m.funding as i128 * dt as i128 / 86_400);
        }
        m.fund_at = I::of(t);
    }
    Ok(())
}

/// Reads every pool given, in pairs, and brings its market up to date.
#[inline(never)]
pub fn load(b: &mut Book, pools: &[AccountView], t: i64) -> R<View> {
    let mut v = [Px { spot: 0, mark: 0, deep: false, ok: false, seen: false }; MARKETS];
    let n = b.n_markets as usize;
    for p in pools.chunks(2) {
        let i = b.markets[..n].iter().position(|m| m.pool == p[0].address().as_ref()).ok_or(E::MissingPool)?;
        if v[i].seen {
            continue;
        }
        let m = &mut b.markets[i];
        let x = price(m, p, t)?;
        accrue(m, t)?;
        if x.deep {
            m.mark = I::of(x.mark);
            m.mark_at = I::of(t);
        }
        v[i] = x;
    }
    Ok(v)
}

/// Price of a fill against the vault: the worse of the live price and the average, moved by the average skew over the fill.
#[inline(never)]
pub fn vault_price(m: &Market, x: &Px, d: i64) -> R<i64> {
    let base = if d > 0 { x.spot.max(x.mark) } else { x.spot.min(x.mark) } as i128;
    let usd = (2 * m.skew.get() as i128 + d as i128) * x.mark as i128 / (2 * LOT);
    let prem = (usd * ONE9 / m.depth.get().max(1) as i128).clamp(-MAX_PREMIUM, MAX_PREMIUM);
    let p = base * (ONE9 + prem);
    i64_(if d > 0 { ceil(p, ONE9) } else { floor(p, ONE9) })
}

// ===================================================================== positions

#[inline(never)]
fn owed(p: &Pos, fund: i128) -> i128 {
    ceil(p.size.get() as i128 * (fund - p.f0.get()), FS)
}
/// Result of a position if it closed at `price`.
#[inline(never)]
fn result(p: &Pos, price: i64, fund: i128) -> i128 {
    p.quote.get() as i128 + floor(p.size.get() as i128 * price as i128, LOT) - owed(p, fund)
}
#[inline(never)]
fn shift(p: &mut Pos, fund: i128, d: i64, price: i64) -> R<()> {
    p.quote = I::of(i64_(p.quote.get() as i128 - owed(p, fund) - ceil(d as i128 * price as i128, LOT))?);
    p.size = I::of(moved(p.size.get(), d)?);
    p.f0 = S::of(fund);
    Ok(())
}

/// Moves the pack's net position. When it closes, its result goes from the vault to the pack, or back.
#[inline(never)]
fn fill_real(b: &mut Book, mi: usize, k: &mut Pack, i: usize, d: i64, price: i64) -> R<()> {
    let m = &mut b.markets[mi];
    let p = &mut k.real[i];
    let (s0, q0, f0, fund) = (p.size.get(), p.quote.get(), p.f0.get(), m.fund.get());
    shift(p, fund, d, price)?;
    let s1 = p.size.get();
    m.skew.add(d)?;
    m.sf = S::of(m.sf.get() - s0 as i128 * f0 + s1 as i128 * fund);
    m.oi = U::of((m.oi.get() - s0.unsigned_abs()).checked_add(s1.unsigned_abs()).ov()?);
    m.quote.add(p.quote.get() - q0)?;
    if s1 == 0 {
        let q = p.quote.get();
        p.quote = I::of(0);
        m.quote.add(-q)?;
        k.cash.add(q)?;
        b.cash.add(q)?;
        b.pool.add(-q)?;
    }
    Ok(())
}
#[inline(never)]
fn fill_runner(r: &mut Runner, i: usize, fund: i128, d: i64, price: i64) -> R<()> {
    let p = &mut r.pos[i];
    shift(p, fund, d, price)?;
    if p.size.get() == 0 {
        let q = p.quote.get();
        p.quote = I::of(0);
        r.realized.add(q)?;
    }
    Ok(())
}
#[inline(never)]
pub fn charge(b: &mut Book, k: &mut Pack, f: i64) -> R<()> {
    let x = f as i128 * b.protocol as i128 / B;
    k.cash.add(-f)?;
    b.cash.add(-f)?;
    b.due.add(x as u64)?;
    b.pool.add(f - x as i64)?;
    b.fees.add(f as u64)
}
#[inline(never)]
pub fn fee(size: i64, price: i64, bps: u16) -> i64 {
    ceil((size as i128).abs() * price as i128 * bps as i128, LOT * B) as i64
}

/// kind: 0 vault, 1 crossed, 2 cut, 3 flattened, 4 liquidated
#[inline(never)]
pub fn log_fill(who: &[u8], agent: &[u8; 32], i: u8, mi: usize, kind: u8, d: i64, price: i64, f: i64, realized: i64) {
    log(1, &[who, agent, &[i, mi as u8, kind], &d.to_le_bytes(), &price.to_le_bytes(), &f.to_le_bytes(), &realized.to_le_bytes()]);
}

/// One fill: the runner's book and the pack's net book move together, at one price and one fee.
#[inline(never)]
pub fn fill(b: &mut Book, mi: usize, k: &mut Pack, r: &mut Runner, i: usize, d: i64, price: i64, bps: u16) -> R<i64> {
    let f = fee(d, price, bps);
    fill_runner(r, i, b.markets[mi].fund.get(), d, price)?;
    r.realized.add(-f)?;
    fill_real(b, mi, k, i, d, price)?;
    charge(b, k, f)?;
    b.volume.add(notional(d, price) as u64)?;
    b.trades.add(1)?;
    Ok(f)
}

/// A pack with nothing open and less than nothing in cash owes money nobody will pay: the vault takes it.
#[inline(never)]
pub fn settle_debt(b: &mut Book, k: &mut Pack) -> R<()> {
    let c = k.cash.get();
    if c < 0 && k.flat() {
        b.pool.add(c)?;
        b.cash.add(-c)?;
        b.bad_debt.add(c.unsigned_abs())?;
        k.cash = I::of(0);
    }
    Ok(())
}
/// Frees the slots nobody uses any more.
#[inline(never)]
pub fn tidy(k: &mut Pack, rs: &[Runner]) {
    for i in 0..SLOTS {
        if k.slots[i] != NONE && k.real[i].size.get() == 0 && rs.iter().all(|r| r.pos[i].size.get() == 0) {
            k.slots[i] = NONE;
        }
    }
}

// ===================================================================== risk

pub struct Risk {
    pub eq: i128,
    pub im: i128,
    pub mm: i128,
}
/// Equity and margin of the net book. `safe`: at the worse of the two prices, for anything that adds risk or takes money out.
#[inline(never)]
pub fn risk(b: &Book, k: &Pack, v: &View, safe: bool) -> R<Risk> {
    let mut x = Risk { eq: k.cash.get() as i128, im: 0, mm: 0 };
    for i in 0..SLOTS {
        let p = &k.real[i];
        let s = p.size.get();
        if s == 0 {
            continue;
        }
        let (m, y) = (&b.markets[k.slots[i] as usize], &v[k.slots[i] as usize]);
        ensure(y.seen, E::MissingPool)?;
        ensure(y.deep, E::Unsettled)?;
        let at = if !safe { y.mark } else if s > 0 { y.mark.min(y.spot) } else { y.mark.max(y.spot) };
        x.eq += result(p, at, m.fund.get());
        let n = notional(s, y.mark);
        x.im += ceil(n * 100, m.lev as i128);
        x.mm += ceil(n * m.mmr as i128, B);
    }
    Ok(x)
}
#[inline(never)]
pub fn need_margin(b: &Book, k: &Pack, v: &View) -> R<()> {
    let x = risk(b, k, v, true)?;
    ensure(x.eq >= x.im + k.pending.get() as i128, E::Margin)
}
/// A runner's equity at the mark: its budget plus everything it made or lost.
#[inline(never)]
pub fn runner_eq(b: &Book, k: &Pack, r: &Runner, v: &View) -> R<i64> {
    let mut e = r.budget.get() as i128 + r.realized.get() as i128;
    for i in 0..SLOTS {
        if r.pos[i].size.get() != 0 {
            let y = &v[k.slots[i] as usize];
            ensure(y.seen, E::MissingPool)?;
            ensure(y.deep, E::Unsettled)?;
            e += result(&r.pos[i], y.mark, b.markets[k.slots[i] as usize].fund.get());
        }
    }
    i64_(e)
}
#[inline(never)]
pub fn stop_at(hwm: i64, bps: u16) -> i64 {
    (hwm as i128 - hwm as i128 * bps as i128 / B) as i64
}

/// Runs before everything an agent does. At the hard stop the agent is locked out until somebody cuts the runner.
#[inline(never)]
pub fn gate(b: &Book, k: &Pack, r: &mut Runner, agent: &AccountView, v: &View, t: i64) -> R<()> {
    ensure(agent.is_signer() && agent.address().as_ref() == r.agent, E::NotAllowed)?;
    ensure(t <= r.until.get(), E::Expired)?;
    ensure(r.state == ACTIVE || r.state == HALVED, E::Closed)?;
    let e = runner_eq(b, k, r, v)?;
    ensure(e > stop_at(r.hwm.get(), r.hard), E::MustCut)?;
    if e <= stop_at(r.hwm.get(), r.soft) {
        r.state = HALVED;
    }
    Ok(())
}
/// The runner's own limits, for an order that adds exposure to it.
#[inline(never)]
pub fn limits(b: &Book, k: &Pack, r: &Runner, mi: usize, s1: i64, v: &View) -> R<()> {
    let m = &b.markets[mi];
    ensure(b.paused == 0 && m.paused == 0, E::IsPaused)?;
    ensure(r.mask >> mi & 1 == 1, E::MarketNotAllowed)?;
    ensure(v[mi].ok, E::Unsettled)?;
    let mut g = notional(s1, v[mi].mark);
    for i in 0..SLOTS {
        if k.slots[i] != NONE && k.slots[i] as usize != mi {
            g += notional(r.pos[i].size.get(), v[k.slots[i] as usize].mark);
        }
    }
    let mut most = r.budget.get() as i128 * r.lev as i128 / 100;
    if r.state == HALVED {
        most /= 2;
    }
    ensure(g <= most, E::OverBudget)
}

/// The vault at the last marks: (equity, net exposure, open interest).
#[inline(never)]
pub fn vault_now(b: &Book) -> (i128, i128, i128) {
    let (mut e, mut x, mut o) = (b.pool.get() as i128, 0, 0);
    for m in &b.markets[..b.n_markets as usize] {
        let (s, p) = (m.skew.get() as i128, m.mark.get() as i128);
        e -= m.quote.get() as i128 + ceil(s * p, LOT) - floor(s * m.fund.get() - m.sf.get(), FS);
        x += notional(m.skew.get(), m.mark.get());
        o += m.oi.get() as i128 * p / LOT;
    }
    (e, x, o)
}
/// Checked after a fill that adds to the vault's exposure or to the open interest.
#[inline(never)]
pub fn vault_holds(b: &Book, mi: usize, skew0: i64, oi0: u64, more_oi: i128) -> R<()> {
    let m = &b.markets[mi];
    let (e, x, o) = vault_now(b);
    if grows(skew0, m.skew.get()) {
        ensure(notional(m.skew.get(), m.mark.get()) <= m.cap.get() as i128, E::OverCap)?;
        ensure(e * b.expo as i128 >= x * B, E::VaultFull)?;
    }
    if m.oi.get() > oi0 || more_oi > 0 {
        ensure(m.oi.get() as i128 * m.mark.get() as i128 / LOT + more_oi <= m.oi_cap.get() as i128, E::OverCap)?;
        ensure(e * B >= (o + more_oi) * b.buffer as i128, E::VaultFull)?;
    }
    Ok(())
}
/// Could the vault take `d` more here?
#[inline(never)]
pub fn vault_takes(b: &Book, mi: usize, d: i64) -> R<bool> {
    let m = &b.markets[mi];
    let s1 = moved(m.skew.get(), d)?;
    if !grows(m.skew.get(), s1) {
        return Ok(true);
    }
    let (e, x, _) = vault_now(b);
    let (n0, n1) = (notional(m.skew.get(), m.mark.get()), notional(s1, m.mark.get()));
    Ok(n1 <= m.cap.get() as i128 && e * b.expo as i128 >= (x - n0 + n1) * B)
}

/// Value of the vault for its shares. `up`: the higher estimate, for deposits. The lower one also counts the price at which
/// traders would close all their skew.
#[inline(never)]
pub fn vault_value(b: &Book, v: &View, up: bool) -> R<i128> {
    let mut e = b.pool.get() as i128;
    for (i, m) in b.markets[..b.n_markets as usize].iter().enumerate() {
        let s = m.skew.get();
        let mut worth = 0;
        if s != 0 {
            let y = &v[i];
            ensure(y.seen, E::MissingPool)?;
            ensure(y.ok, E::Unsettled)?;
            let p = if (s > 0) == up { y.spot.min(y.mark) } else { y.spot.max(y.mark) } as i128;
            worth = if up { floor(s as i128 * p, LOT) } else { ceil(s as i128 * p, LOT) + notional(s, y.mark) * notional(s, y.mark) / (2 * m.depth.get().max(1) as i128) };
        }
        e -= m.quote.get() as i128 + worth - floor(s as i128 * m.fund.get() - m.sf.get(), FS);
    }
    Ok(e)
}

// ===================================================================== orders waiting for a round

pub fn round_of(t: i64) -> i64 {
    (t + CUTOFF) / STEP
}
pub fn close_of(id: i64) -> i64 {
    (id + 1) * STEP
}
/// Takes an order back: its margin is free again.
#[inline(never)]
pub fn release(b: &mut Book, k: &mut Pack, r: &mut Runner) -> R<()> {
    let id = r.round.get();
    if id == 0 {
        return Ok(());
    }
    k.pending.add(-r.o_margin.get())?;
    let x = &mut b.markets[r.o_market as usize].rounds[(id % RING as i64) as usize];
    if x.id.get() == id && x.done == 0 {
        x.count = x.count.saturating_sub(1);
    }
    r.round = I::of(0);
    r.o_margin = I::of(0);
    Ok(())
}
/// Orders of rounds that nobody settled in time are over.
#[inline(never)]
pub fn sweep(b: &mut Book, k: &mut Pack, rs: &mut [Runner], t: i64) -> R<()> {
    for r in rs {
        if r.round.get() != 0 && t > close_of(r.round.get()) + GRACE {
            release(b, k, r)?;
        }
    }
    Ok(())
}

// ===================================================================== closing

/// Closes one runner against the vault and locks its agent out.
#[inline(never)]
pub fn close_runner(b: &mut Book, k: &mut Pack, r: &mut Runner, who: &[u8], i: u8, v: &View) -> R<()> {
    release(b, k, r)?;
    for s in 0..SLOTS {
        let d = -r.pos[s].size.get();
        if d == 0 {
            continue;
        }
        let mi = k.slots[s] as usize;
        ensure(v[mi].seen, E::MissingPool)?;
        let (p, bps) = (vault_price(&b.markets[mi], &v[mi], d)?, b.markets[mi].taker);
        let f = fill(b, mi, k, r, s, d, p, bps)?;
        log_fill(who, &r.agent, i, mi, 2, d, p, f, r.realized.get());
    }
    r.state = CUT;
    Ok(())
}

/// Closes the net book against the vault and every runner's book at the same price. The fee is shared by size.
/// Returns the closed notional.
#[inline(never)]
pub fn flatten_all(b: &mut Book, k: &mut Pack, rs: &mut [Runner], who: &[u8], v: &View, kind: u8) -> R<i128> {
    let mut closed = 0;
    for r in rs.iter_mut() {
        release(b, k, r)?;
        r.state = CUT;
    }
    for s in 0..SLOTS {
        if k.slots[s] == NONE {
            continue;
        }
        let (mi, d) = (k.slots[s] as usize, -k.real[s].size.get());
        ensure(v[mi].seen, E::MissingPool)?;
        let (mut p, mut f) = (v[mi].mark, 0);
        if d != 0 {
            p = vault_price(&b.markets[mi], &v[mi], d)?;
            f = fee(d, p, b.markets[mi].taker);
            fill_real(b, mi, k, s, d, p)?;
            charge(b, k, f)?;
            closed += notional(d, p);
            b.volume.add(notional(d, p) as u64)?;
            b.trades.add(1)?;
        }
        let gross: u128 = rs.iter().map(|r| r.pos[s].size.get().unsigned_abs() as u128).sum();
        for (i, r) in rs.iter_mut().enumerate() {
            let z = -r.pos[s].size.get();
            if z != 0 {
                let part = (f as u128 * z.unsigned_abs() as u128 / gross) as i64;
                fill_runner(r, s, b.markets[mi].fund.get(), z, p)?;
                r.realized.add(-part)?;
                log_fill(who, &r.agent, i as u8, mi, kind, z, p, part, r.realized.get());
            }
        }
    }
    tidy(k, rs);
    Ok(closed)
}

//! VARGO engine: one USDC margin account, up to 16 AI agents, one netted perpetuals book.
//!
//! A pack is an owner's margin account. It seats up to 16 runners. A runner is one agent with its own key, budget, markets,
//! leverage cap, expiry and stops. Margin is counted on the pack's net position, so two agents on opposite sides do not lock
//! margin twice. An agent can trade inside its limits, and nothing else: it can never move the owner's money out.
//!
//! Orders fill at once against the vault, or wait for a round: every five seconds, opposite orders cross at one price, the
//! average of the pool over the 30 seconds that end at the round's exact close.
//!
//! Prices are read on chain from Raydium concentrated liquidity pools, the live price and a time weighted average. Nobody signs
//! a price. Fills against the vault use the worse of the two for whoever trades, so a price moved for one transaction, or an
//! average that lags, gives nothing.
//!
//! Stops and liquidations are open to anyone. After the setup is closed, every change that adds risk waits 48 hours. The
//! guardian can only stop new risk. Leaving is never paused.
#![no_std]
#![allow(clippy::too_many_arguments)]

pub mod engine;
pub mod math;
pub mod state;
mod util;

use engine::*;
use math::*;
use pinocchio::{
    error::ProgramError,
    sysvars::{rent::Rent, Sysvar},
    AccountView, Address, ProgramResult, Resize,
};
use state::*;
use util::*;

#[cfg(target_os = "solana")]
mod entry {
    pinocchio::program_entrypoint!(super::process);
    pinocchio::no_allocator!();
    /// A panic only stops the transaction. No message is built: every byte of the program is paid as rent.
    #[panic_handler]
    fn panic(_: &core::panic::PanicInfo) -> ! {
        unsafe { pinocchio::syscalls::abort() }
    }
}

const DELAY: i64 = 48 * 3600;
/// A deposit in the vault stays a day at least.
const HOLD: i64 = 24 * 3600;
const WEEK: i64 = 7 * 86_400;
const HALF_LIFE: i64 = 3600;
const MIN_LOT: u64 = 2_000_000;
const MIN_CROSS: i128 = 1_000_000;
const MAX_ORDERS: usize = 16;
const LIQ_FEE: i128 = 50;
/// Token units per USDC unit, Q64.64. Both have 6 decimals: ONE is one token per USDC.
const MIN_START: u128 = ONE;
const MAX_START: u128 = ONE * 1_000_000_000_000;
/// Virtual shares: 1 USDC of equity starts as 1e9 shares, and a donation cannot move the first deposit.
const VS: i128 = 1_000;

#[repr(u32)]
#[derive(Clone, Copy)]
pub enum E {
    NotAllowed = 1,
    IsPaused,
    Unsettled,
    Slippage,
    Unknown,
    BadParam,
    Margin,
    MustCut,
    OverCap,
    VaultFull,
    OverBudget,
    MarketNotAllowed,
    Expired,
    Early,
    BadAccount,
    MissingPool,
    Overflow,
    Closed,
    NoSlot,
    Waiting,
    RoundFull,
    NoRound,
    MissingPack,
    NotLiquidatable,
    Nothing,
    NotFlat,
    Held,
    NoSale,
    WrongSale,
    TooExpensive,
    LotTooSmall,
    Done,
}
impl From<E> for ProgramError {
    fn from(e: E) -> Self {
        ProgramError::Custom(e as u32)
    }
}
pub type R<T> = Result<T, ProgramError>;
#[inline(always)]
pub fn ensure(c: bool, e: E) -> R<()> {
    if c {
        Ok(())
    } else {
        Err(e.into())
    }
}
pub trait Ov<T> {
    fn ov(self) -> R<T>;
}
impl<T> Ov<T> for Option<T> {
    #[inline(always)]
    fn ov(self) -> R<T> {
        self.ok_or(ProgramError::Custom(E::Overflow as u32))
    }
}
#[inline(never)]
fn amount(d: &mut Rd) -> R<i64> {
    let x = i64::try_from(d.u64()?).ok().ov()?;
    ensure(x > 0, E::BadParam)?;
    Ok(x)
}

pub fn process(pid: &Address, a: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let mut d = Rd(data);
    let a = &*a;
    match d.u8()? {
        0 => init(pid, a),
        1 => trade(pid, a, &mut d),
        2 => queue(pid, a, &mut d),
        3 => settle(pid, a, &mut d),
        4 => pack_open(pid, a, &mut d),
        5 => pack_deposit(pid, a, &mut d),
        6 => pack_withdraw(pid, a, &mut d),
        7 => runner_set(pid, a, &mut d),
        8 => runner_cut(pid, a, &mut d),
        9 => runner_rearm(pid, a, &mut d),
        10 => pack_flatten(pid, a),
        11 => pack_close(pid, a),
        12 => enforce(pid, a, &mut d),
        13 => liquidate(pid, a),
        14 => pay_agent(pid, a, &mut d),
        15 => lp_deposit(pid, a, &mut d),
        16 => lp_withdraw(pid, a, &mut d),
        17 => sweep_pot(pid, a),
        18 => burn_open(pid, a),
        19 => burn_buy(pid, a, &mut d),
        20 => poke(pid, a),
        21 => agent_list(pid, a, &mut d),
        22 => trace(pid, a, &mut d),
        30 => list_market(pid, a, &mut d, data),
        31 => set_market(pid, a, &mut d, data),
        32 => set_pool(pid, a, &mut d, data),
        33 => set_risk(pid, a, &mut d, data),
        34 => set_roles(pid, a, &mut d, data),
        35 => set_pause(pid, a, &mut d, data),
        36 => set_token(pid, a),
        37 => close_setup(pid, a),
        38 => propose(pid, a, &mut d),
        39 => propose_cancel(pid, a),
        _ => Err(E::Unknown.into()),
    }
}

// ===================================================================== trading

fn owner(k: &Pack, x: &AccountView) -> R<()> {
    ensure(x.is_signer() && x.address().as_ref() == k.owner, E::NotAllowed)
}

/// An agent's order against the vault. accounts: agent (signer), book, pack, pools of every market the pack holds and of this one
/// data: runner, market, size (1e-8, negative sells), limit price (0: none), 1 when it may only reduce
#[inline(never)]
fn trade(pid: &Address, a: &[AccountView], d: &mut Rd) -> ProgramResult {
    let b = book(pid, a, 5)?;
    let (ri, mi, size, limit, reduce) = (d.u8()?, d.u8()? as usize, d.i64()?, d.i64()?, d.u8()?);
    let (k, rs) = pack(pid, &a[2])?;
    let t = now()?;
    ensure(mi < b.n_markets as usize && (ri as usize) < rs.len(), E::Unknown)?;
    ensure(size != 0 && size.unsigned_abs() <= MAX_SIZE as u64 && limit >= 0, E::BadParam)?;
    let v = load(b, &a[3..], t)?;
    ensure(v[mi].seen, E::MissingPool)?;
    sweep(b, k, rs, t)?;
    gate(b, k, &mut rs[ri as usize], &a[0], &v, t)?;
    let i = k.slot_or_new(mi)?;
    let r = &mut rs[ri as usize];
    let s1 = moved(r.pos[i].size.get(), size)?;
    let more = grows(r.pos[i].size.get(), s1);
    let more_net = grows(k.real[i].size.get(), moved(k.real[i].size.get(), size)?);
    ensure(!(reduce == 1 && more), E::BadParam)?;
    if more {
        limits(b, k, r, mi, s1, &v)?;
    }
    if more_net {
        ensure(v[mi].ok, E::Unsettled)?;
    }
    let price = vault_price(&b.markets[mi], &v[mi], size)?;
    ensure(limit == 0 || if size > 0 { price <= limit } else { price >= limit }, E::Slippage)?;
    let (skew0, oi0, bps) = (b.markets[mi].skew.get(), b.markets[mi].oi.get(), b.markets[mi].taker);
    let f = fill(b, mi, k, r, i, size, price, bps)?;
    if more || more_net {
        need_margin(b, k, &v)?;
    }
    vault_holds(b, mi, skew0, oi0, 0)?;
    let e = runner_eq(b, k, r, &v)?;
    if e > r.hwm.get() {
        r.hwm = I::of(e);
    }
    log_fill(a[2].address().as_ref(), &r.agent, ri, mi, 0, size, price, f, r.realized.get());
    settle_debt(b, k)?;
    tidy(k, rs);
    Ok(())
}

/// An agent's order for the next round. One at a time for each runner. Its margin is set aside until the round is over.
/// accounts: the same as `trade`. data: runner, market, size, limit price (0: none), 1 when what does not cross may go to the vault
#[inline(never)]
fn queue(pid: &Address, a: &[AccountView], d: &mut Rd) -> ProgramResult {
    let b = book(pid, a, 5)?;
    let (ri, mi, size, limit, rest) = (d.u8()?, d.u8()? as usize, d.i64()?, d.i64()?, d.u8()?);
    let (k, rs) = pack(pid, &a[2])?;
    let t = now()?;
    ensure(mi < b.n_markets as usize && (ri as usize) < rs.len(), E::Unknown)?;
    ensure(size != 0 && size.unsigned_abs() <= MAX_SIZE as u64 && limit >= 0 && rest < 2, E::BadParam)?;
    let v = load(b, &a[3..], t)?;
    ensure(v[mi].seen, E::MissingPool)?;
    ensure(v[mi].ok, E::Unsettled)?;
    sweep(b, k, rs, t)?;
    gate(b, k, &mut rs[ri as usize], &a[0], &v, t)?;
    let i = k.slot_or_new(mi)?;
    let r = &mut rs[ri as usize];
    ensure(r.round.get() == 0, E::Waiting)?;
    let n = notional(size, v[mi].mark);
    ensure(n >= MIN_CROSS, E::BadParam)?;
    let s1 = moved(r.pos[i].size.get(), size)?;
    let more = grows(r.pos[i].size.get(), s1);
    let more_net = grows(k.real[i].size.get(), moved(k.real[i].size.get(), size)?);
    if more {
        limits(b, k, r, mi, s1, &v)?;
    }
    // Other orders of the pack may settle first and turn a hedge into a position, so only a lone reduction goes without margin.
    let free = !more && !more_net && k.pending.get() == 0;
    let id = round_of(t);
    let x = &mut b.markets[mi].rounds[(id % RING as i64) as usize];
    if x.id.get() != id {
        x.id = I::of(id);
        x.count = 0;
        x.done = 0;
    }
    ensure((x.count as usize) < MAX_ORDERS && x.done == 0, E::RoundFull)?;
    x.count += 1;
    r.round = I::of(id);
    r.o_market = mi as u8;
    r.o_rest = rest;
    r.o_size = I::of(size);
    r.o_limit = I::of(limit);
    r.o_margin = I::of(0);
    if !free {
        let g = i64_(ceil(n * 100, b.markets[mi].lev as i128))?;
        r.o_margin = I::of(g);
        k.pending.add(g)?;
        need_margin(b, k, &v)?;
    }
    if more_net {
        vault_holds(b, mi, b.markets[mi].skew.get(), b.markets[mi].oi.get(), n)?;
    }
    log(2, &[a[2].address().as_ref(), &r.agent, &[ri, mi as u8, rest], &id.to_le_bytes(), &size.to_le_bytes(), &limit.to_le_bytes()]);
    tidy(k, rs);
    Ok(())
}

/// Settles a round: opposite orders cross at its one price, the larger side pro rata. What is left of the orders that allow it
/// goes to the vault, inside their limit. Anyone may call it, with every pack that has an order in the round.
/// accounts: anyone, book, pool, observation, packs. data: market, round
#[inline(never)]
fn settle(pid: &Address, a: &[AccountView], d: &mut Rd) -> ProgramResult {
    let b = book(pid, a, 5)?;
    let (mi, id) = (d.u8()? as usize, d.i64()?);
    let t = now()?;
    ensure(mi < b.n_markets as usize && id > 0, E::Unknown)?;
    let y = {
        let v = load(b, &a[2..4], t)?;
        ensure(v[mi].seen, E::MissingPool)?;
        v[mi]
    };
    let ring = (id % RING as i64) as usize;
    let (count, close) = (b.markets[mi].rounds[ring].count as usize, close_of(id));
    ensure(b.markets[mi].rounds[ring].id.get() == id && b.markets[mi].rounds[ring].done == 0 && count > 0, E::NoRound)?;
    ensure(t >= close, E::Early)?;
    ensure(t <= close + GRACE, E::Expired)?;
    let price = cross_price(&b.markets[mi], &a[2..4], close)?;
    let gap = (price as i128 - y.spot as i128).abs() * 10_000;
    ensure(y.deep && gap <= b.markets[mi].band as i128 * price.min(y.spot) as i128, E::Unsettled)?;

    let ks = &a[4..];
    ensure(ks.len() <= MAX_ORDERS, E::BadParam)?;
    let mut o = [(0u8, 0u8); MAX_ORDERS];
    let mut n = 0;
    for (i, x) in ks.iter().enumerate() {
        ensure(ks[..i].iter().all(|z| z.address() != x.address()), E::BadAccount)?;
        let (_, rs) = pack(pid, x)?;
        for (j, r) in rs.iter().enumerate() {
            if r.round.get() == id && r.o_market as usize == mi {
                ensure(n < MAX_ORDERS, E::BadParam)?;
                o[n] = (i as u8, j as u8);
                n += 1;
            }
        }
    }
    ensure(n == count, E::MissingPack)?;

    // Which orders still stand.
    let mut size = [0i64; MAX_ORDERS];
    let (mut buys, mut sells) = (0i64, 0i64);
    for q in 0..n {
        let (k, rs) = pack(pid, &ks[o[q].0 as usize])?;
        let r = &rs[o[q].1 as usize];
        let (s, l) = (r.o_size.get(), r.o_limit.get());
        let (p0, n0) = k.slot(mi).map_or((0, 0), |i| (r.pos[i].size.get(), k.real[i].size.get()));
        let more = grows(p0, moved(p0, s)?);
        let adds = more || grows(n0, moved(n0, s)?);
        let stands = (r.state == ACTIVE || r.state == HALVED)
            && t <= r.until.get()
            && (l == 0 || if s > 0 { price <= l } else { price >= l })
            && !(adds && (r.o_margin.get() == 0 || b.paused == 1 || b.markets[mi].paused == 1))
            && (k.slot(mi).is_some() || k.slot(NONE as usize).is_some());
        if stands {
            size[q] = s;
            if s > 0 {
                buys = buys.checked_add(s).ov()?;
            } else {
                sells = sells.checked_add(-s).ov()?;
            }
        }
    }
    let (matched, larger, heavy) = (buys.min(sells), buys.max(sells), if buys > sells { 1i64 } else { -1 });

    // What each order crosses, and what the vault takes.
    let mut cross = size;
    let mut rest = [0i64; MAX_ORDERS];
    let (mut to_vault, mut at) = (0i64, 0i64);
    if buys != sells {
        for q in 0..n {
            if size[q] != 0 && size[q].signum() == heavy {
                cross[q] = (size[q] as i128 * matched as i128 / larger as i128) as i64;
                let (_, rs) = pack(pid, &ks[o[q].0 as usize])?;
                if rs[o[q].1 as usize].o_rest == 1 && y.ok {
                    rest[q] = size[q] - cross[q];
                    to_vault += rest[q];
                }
            }
        }
        if to_vault != 0 {
            // The price of the whole rest is the worst one: an order that refuses it leaves, and the others only do better.
            let worst = vault_price(&b.markets[mi], &y, to_vault)?;
            for q in 0..n {
                if rest[q] != 0 {
                    let (_, rs) = pack(pid, &ks[o[q].0 as usize])?;
                    let l = rs[o[q].1 as usize].o_limit.get();
                    if !(l == 0 || if heavy > 0 { worst <= l } else { worst >= l }) {
                        to_vault -= rest[q];
                        rest[q] = 0;
                    }
                }
            }
            if to_vault != 0 && vault_takes(b, mi, to_vault)? {
                at = vault_price(&b.markets[mi], &y, to_vault)?;
            } else {
                to_vault = 0;
                rest = [0; MAX_ORDERS];
            }
        }
    }

    let mut dropped = 0u8;
    for q in 0..n {
        let x = &ks[o[q].0 as usize];
        let (k, rs) = pack(pid, x)?;
        release(b, k, &mut rs[o[q].1 as usize])?;
        if size[q] == 0 {
            dropped += 1;
            continue;
        }
        let i = k.slot_or_new(mi)?;
        let r = &mut rs[o[q].1 as usize];
        for (kind, s, p, bps) in [(1u8, cross[q], price, b.markets[mi].cross), (0, rest[q], at, b.markets[mi].taker)] {
            if s != 0 {
                let f = fill(b, mi, k, r, i, s, p, bps)?;
                log_fill(x.address().as_ref(), &r.agent, o[q].1, mi, kind, s, p, f, r.realized.get());
            }
        }
        settle_debt(b, k)?;
        tidy(k, rs);
    }
    b.crossed.add(2 * notional(matched, price) as u64)?;
    b.markets[mi].rounds[ring].done = 1;
    log(3, &[&[mi as u8, n as u8, dropped], &id.to_le_bytes(), &price.to_le_bytes(), &matched.to_le_bytes(), &to_vault.to_le_bytes(), &at.to_le_bytes()]);
    Ok(())
}

// ===================================================================== the owner

/// accounts: owner (signer), book, pack, system. data: index
#[inline(never)]
fn pack_open(pid: &Address, a: &[AccountView], d: &mut Rd) -> ProgramResult {
    let b = book(pid, a, 4)?;
    let n = d.u16()?;
    let who = a[0].address();
    let (k, bump) = Address::find_program_address(&[b"pack", who.as_ref(), &n.to_le_bytes()], pid);
    ensure(*a[2].address() == k, E::BadAccount)?;
    ensure(a[2].is_data_empty(), E::Done)?;
    create_pda(&a[0], &a[2], Pack::LEN, Pack::LEN, pid, &[b"pack", who.as_ref(), &n.to_le_bytes(), &[bump]])?;
    let x = unsafe { &mut *(a[2].data_ptr() as *mut Pack) };
    x.disc = PACK;
    x.bump = bump;
    x.index = n;
    x.owner = who.to_bytes();
    x.since = I::of(now()?);
    x.slots = [NONE; SLOTS];
    b.packs.add(1)?;
    log(4, &[a[2].address().as_ref(), who.as_ref()]);
    Ok(())
}

/// Anyone can fund a pack, only its owner takes money out. accounts: payer (signer), book, pack, vault, payer USDC, token
#[inline(never)]
fn pack_deposit(pid: &Address, a: &[AccountView], d: &mut Rd) -> ProgramResult {
    let b = book(pid, a, 6)?;
    let (k, _) = pack(pid, &a[2])?;
    let x = amount(d)?;
    ensure(a[0].is_signer() && a[3].address().as_ref() == b.vault, E::BadAccount)?;
    ensure(b.paused == 0, E::IsPaused)?;
    k.cash.add(x)?;
    k.net_in.add(x)?;
    b.cash.add(x)?;
    ensure(k.cash.get() <= b.pack_cap.get() as i64, E::OverCap)?;
    transfer(&a[4], &a[3], &a[0], x as u64, None)?;
    log(5, &[a[2].address().as_ref(), &x.to_le_bytes()]);
    Ok(())
}

/// What is not needed as margin leaves at any time. accounts: owner (signer), book, pack, vault, USDC account to pay, token, pools
/// data: amount, or the largest number for everything that is free
#[inline(never)]
fn pack_withdraw(pid: &Address, a: &[AccountView], d: &mut Rd) -> ProgramResult {
    let b = book(pid, a, 6)?;
    let (k, rs) = pack(pid, &a[2])?;
    let want = d.u64()?;
    let t = now()?;
    owner(k, &a[0])?;
    ensure(a[3].address().as_ref() == b.vault, E::BadAccount)?;
    let v = load(b, &a[6..], t)?;
    sweep(b, k, rs, t)?;
    let r = risk(b, k, &v, true)?;
    let free = r.eq - r.im - k.pending.get() as i128;
    let x = if want == u64::MAX { i64_(free)? } else { i64::try_from(want).ok().ov()? };
    ensure(x > 0 && x as i128 <= free, E::Margin)?;
    k.cash.add(-x)?;
    k.net_in.add(-x)?;
    b.cash.add(-x)?;
    transfer(&a[3], &a[4], &a[1], x as u64, Some(b.bump))?;
    log(6, &[a[2].address().as_ref(), &x.to_le_bytes()]);
    Ok(())
}

/// Seats an agent, or changes its limits. A queued order of this runner is dropped.
/// accounts: owner (signer), book, pack, system
/// data: runner, agent key, expiry, budget, markets, leverage, soft stop, hard stop, share of the profit
#[inline(never)]
fn runner_set(pid: &Address, a: &[AccountView], d: &mut Rd) -> ProgramResult {
    let b = book(pid, a, 4)?;
    let i = d.u8()? as usize;
    let agent: [u8; 32] = d.take(32)?.try_into().map_err(|_| E::BadParam)?;
    let (until, budget, mask, lev, soft, hard, perf) = (d.i64()?, amount(d)?, d.u32()?, d.u16()?, d.u16()?, d.u16()?, d.u16()?);
    let t = now()?;
    ensure(agent != [0; 32] && until > t && (10..=2_000).contains(&lev) && soft > 0 && soft < hard && hard < 10_000 && perf <= 3_000, E::BadParam)?;
    let n = {
        let (k, _) = pack(pid, &a[2])?;
        owner(k, &a[0])?;
        k.n as usize
    };
    ensure(i <= n && i < RUNNERS, E::BadParam)?;
    if i == n {
        let len = Pack::LEN + (n + 1) * Runner::LEN;
        let need = Rent::get()?.try_minimum_balance(len)?;
        if a[2].lamports() < need {
            pay(&a[0], &a[2], need - a[2].lamports());
        }
        unsafe { a[2].clone().resize_unchecked(len)? };
        unsafe { (*(a[2].data_ptr() as *mut Pack)).n += 1 };
    }
    let (k, rs) = pack(pid, &a[2])?;
    let r = &mut rs[i];
    if i == n {
        r.state = ACTIVE;
        r.last_fee = I::of(t);
    }
    release(b, k, r)?;
    // The high marks move with the budget, so a larger budget never reads as profit.
    let x = budget - r.budget.get() as i64;
    r.hwm.add(x)?;
    r.fee_hwm.add(x)?;
    r.agent = agent;
    r.until = I::of(until);
    r.budget = U::of(budget as u64);
    r.mask = mask;
    r.lev = lev;
    r.soft = soft;
    r.hard = hard;
    r.perf = perf;
    log(7, &[a[2].address().as_ref(), &agent, &[i as u8], &until.to_le_bytes(), &budget.to_le_bytes(), &mask.to_le_bytes(), &lev.to_le_bytes(), &soft.to_le_bytes(), &hard.to_le_bytes(), &perf.to_le_bytes()]);
    Ok(())
}

#[inline(never)]
fn state_log(x: &AccountView, r: &Runner, i: u8, e: i64) {
    log(8, &[x.address().as_ref(), &r.agent, &[i, r.state], &e.to_le_bytes()]);
}

/// Closes a runner. It may have been the hedge of another one: when the net book grew and the pack cannot carry it, everything
/// is closed.
#[inline(never)]
fn cut(b: &mut Book, k: &mut Pack, rs: &mut [Runner], x: &AccountView, i: u8, v: &View, e: i64) -> ProgramResult {
    let mut before = [0i64; SLOTS];
    for s in 0..SLOTS {
        before[s] = k.real[s].size.get();
    }
    close_runner(b, k, &mut rs[i as usize], x.address().as_ref(), i, v)?;
    state_log(x, &rs[i as usize], i, e);
    if (0..SLOTS).any(|s| grows(before[s], k.real[s].size.get())) {
        let r = risk(b, k, v, true)?;
        if r.eq < r.im + k.pending.get() as i128 {
            flatten_all(b, k, rs, x.address().as_ref(), v, 3)?;
        }
    }
    settle_debt(b, k)?;
    tidy(k, rs);
    Ok(())
}

/// The kill switch for one agent. accounts: owner (signer), book, pack, pools. data: runner
#[inline(never)]
fn runner_cut(pid: &Address, a: &[AccountView], d: &mut Rd) -> ProgramResult {
    let b = book(pid, a, 3)?;
    let (k, rs) = pack(pid, &a[2])?;
    let i = d.u8()?;
    owner(k, &a[0])?;
    ensure((i as usize) < rs.len(), E::Unknown)?;
    let v = load(b, &a[3..], now()?)?;
    let e = runner_eq(b, k, &rs[i as usize], &v)?;
    cut(b, k, rs, &a[2], i, &v, e)
}

/// Lets an agent back in, its stops counted from its equity now. accounts: owner (signer), book, pack, pools. data: runner
#[inline(never)]
fn runner_rearm(pid: &Address, a: &[AccountView], d: &mut Rd) -> ProgramResult {
    let b = book(pid, a, 3)?;
    let (k, rs) = pack(pid, &a[2])?;
    let i = d.u8()?;
    owner(k, &a[0])?;
    ensure((i as usize) < rs.len(), E::Unknown)?;
    let v = load(b, &a[3..], now()?)?;
    let e = runner_eq(b, k, &rs[i as usize], &v)?;
    ensure(e > 0, E::BadParam)?;
    let r = &mut rs[i as usize];
    r.state = ACTIVE;
    r.hwm = I::of(e);
    state_log(&a[2], r, i, e);
    Ok(())
}

/// Closes everything and locks every agent out. accounts: owner (signer), book, pack, pools
#[inline(never)]
fn pack_flatten(pid: &Address, a: &[AccountView]) -> ProgramResult {
    let b = book(pid, a, 3)?;
    let (k, rs) = pack(pid, &a[2])?;
    owner(k, &a[0])?;
    let v = load(b, &a[3..], now()?)?;
    flatten_all(b, k, rs, a[2].address().as_ref(), &v, 3)?;
    settle_debt(b, k)
}

/// Gives the rent back. The pack must be empty. accounts: owner (signer), book, pack
#[inline(never)]
fn pack_close(pid: &Address, a: &[AccountView]) -> ProgramResult {
    let b = book(pid, a, 3)?;
    let (k, rs) = pack(pid, &a[2])?;
    owner(k, &a[0])?;
    sweep(b, k, rs, now()?)?;
    ensure(k.cash.get() == 0 && k.pending.get() == 0 && k.slots.iter().all(|&s| s == NONE) && rs.iter().all(|r| r.round.get() == 0), E::NotFlat)?;
    close(&a[2], &a[0]);
    Ok(())
}

// ===================================================================== open to anyone

/// Runs a runner's stops: half its limits at the soft one, closed at the hard one, and its high mark follows its equity.
/// accounts: anyone, book, pack, pools. data: runner
#[inline(never)]
fn enforce(pid: &Address, a: &[AccountView], d: &mut Rd) -> ProgramResult {
    let b = book(pid, a, 3)?;
    let (k, rs) = pack(pid, &a[2])?;
    let i = d.u8()?;
    ensure((i as usize) < rs.len(), E::Unknown)?;
    let v = load(b, &a[3..], now()?)?;
    let r = &mut rs[i as usize];
    ensure(r.state == ACTIVE || r.state == HALVED, E::Closed)?;
    let e = runner_eq(b, k, r, &v)?;
    if e <= stop_at(r.hwm.get(), r.hard) {
        // The live price must be near its average: a stop never fires on a price that somebody just pushed.
        for s in 0..SLOTS {
            ensure(r.pos[s].size.get() == 0 || v[k.slots[s] as usize].ok, E::Unsettled)?;
        }
        return cut(b, k, rs, &a[2], i, &v, e);
    }
    if r.state == ACTIVE && e <= stop_at(r.hwm.get(), r.soft) {
        r.state = HALVED;
        release(b, k, r)?;
        state_log(&a[2], r, i, e);
        return Ok(());
    }
    ensure(e > r.hwm.get(), E::Nothing)?;
    r.hwm = I::of(e);
    Ok(())
}

/// Closes a pack whose equity is under its maintenance margin. The caller gets 0.5% of what was closed, from what is left.
/// accounts: anyone, book, pack, vault, USDC account to pay, token, pools
#[inline(never)]
fn liquidate(pid: &Address, a: &[AccountView]) -> ProgramResult {
    let b = book(pid, a, 6)?;
    let (k, rs) = pack(pid, &a[2])?;
    ensure(a[3].address().as_ref() == b.vault, E::BadAccount)?;
    let v = load(b, &a[6..], now()?)?;
    let r = risk(b, k, &v, false)?;
    ensure(r.mm > 0 && r.eq < r.mm, E::NotLiquidatable)?;
    let closed = flatten_all(b, k, rs, a[2].address().as_ref(), &v, 4)?;
    let f = (closed * LIQ_FEE / 10_000).min(k.cash.get().max(0) as i128) as i64;
    k.cash.add(-f)?;
    b.cash.add(-f)?;
    settle_debt(b, k)?;
    transfer(&a[3], &a[4], &a[1], f as u64, Some(b.bump))?;
    log(9, &[a[2].address().as_ref(), &k.owner, &i64_(r.eq)?.to_le_bytes(), &i64_(closed)?.to_le_bytes(), &f.to_le_bytes()]);
    Ok(())
}

/// Pays an agent its share of new highs, once a week at most. Only profit already closed counts, less any open loss.
/// accounts: anyone, book, pack, vault, the agent's USDC account, token, pools. data: runner
#[inline(never)]
fn pay_agent(pid: &Address, a: &[AccountView], d: &mut Rd) -> ProgramResult {
    let b = book(pid, a, 6)?;
    let (k, rs) = pack(pid, &a[2])?;
    let i = d.u8()?;
    let t = now()?;
    ensure((i as usize) < rs.len(), E::Unknown)?;
    let r = &mut rs[i as usize];
    ensure(a[3].address().as_ref() == b.vault && a[4].owned_by(&TOKEN) && a[4].data_len() == 165 && bytes(&a[4])[32..64] == r.agent, E::BadAccount)?;
    ensure(t >= r.last_fee.get() + WEEK, E::Early)?;
    let v = load(b, &a[6..], t)?;
    let e = runner_eq(b, k, r, &v)?.min(r.budget.get() as i64 + r.realized.get());
    ensure(e > r.fee_hwm.get(), E::Nothing)?;
    let f = ((e - r.fee_hwm.get()) as i128 * r.perf as i128 / 10_000) as i64;
    ensure(f > 0, E::Nothing)?;
    r.fee_hwm = I::of(e);
    r.last_fee = I::of(t);
    k.cash.add(-f)?;
    k.paid.add(f)?;
    b.cash.add(-f)?;
    need_margin(b, k, &v)?;
    transfer(&a[3], &a[4], &a[1], f as u64, Some(b.bump))?;
    log(12, &[a[2].address().as_ref(), &rs[i as usize].agent, &[i], &f.to_le_bytes()]);
    Ok(())
}

/// Brings the marks and the funding of the given markets up to date. accounts: anyone, book, pools
#[inline(never)]
fn poke(pid: &Address, a: &[AccountView]) -> ProgramResult {
    let b = book(pid, a, 4)?;
    load(b, &a[2..], now()?)?;
    Ok(())
}

/// An agent offers its services, or changes its offer. accounts: agent (signer), book, listing, system
/// data: share of the profit it asks, name, link
#[inline(never)]
fn agent_list(pid: &Address, a: &[AccountView], d: &mut Rd) -> ProgramResult {
    book(pid, a, 4)?;
    let (f, name, link) = (d.u16()?, d.str()?, d.str()?);
    let who = a[0].address();
    ensure(a[0].is_signer(), E::NotAllowed)?;
    ensure(f <= 3_000 && !name.is_empty() && name.len() <= 32, E::BadParam)?;
    let (k, bump) = Address::find_program_address(&[b"agent", who.as_ref()], pid);
    ensure(*a[2].address() == k, E::BadAccount)?;
    if a[2].is_data_empty() {
        create_pda(&a[0], &a[2], Agent::LEN, Agent::LEN, pid, &[b"agent", who.as_ref(), &[bump]])?;
    }
    let x = unsafe { &mut *(a[2].data_ptr() as *mut Agent) };
    x.disc = AGENT;
    x.fee = f;
    x.key = who.to_bytes();
    if x.at.get() == 0 {
        x.at = I::of(now()?);
    }
    x.name = [0; 32];
    x.link = [0; 96];
    x.name[..name.len()].copy_from_slice(name);
    x.link[..link.len()].copy_from_slice(link);
    log(15, &[who.as_ref(), &f.to_le_bytes()]);
    Ok(())
}

/// Commits the Merkle root of the decision traces signed by agents. accounts: keeper (signer), book. data: root, number of traces
#[inline(never)]
fn trace(pid: &Address, a: &[AccountView], d: &mut Rd) -> ProgramResult {
    let b = book(pid, a, 2)?;
    let (root, n) = (d.take(32)?, d.u32()?);
    ensure(a[0].is_signer() && a[0].address().as_ref() == b.keeper, E::NotAllowed)?;
    let mut x = [0u8; 64];
    x[..32].copy_from_slice(&b.traces);
    x[32..].copy_from_slice(root);
    b.traces = sha256(&x);
    b.trace_n.add(n as u64)?;
    log(14, &[root, &n.to_le_bytes(), &b.traces]);
    Ok(())
}

// ===================================================================== the vault

/// Pools of every market with a skew must be given. accounts: user (signer), book, vault, user USDC, position, system, token, pools
/// data: amount, least shares
#[inline(never)]
fn lp_deposit(pid: &Address, a: &[AccountView], d: &mut Rd) -> ProgramResult {
    let b = book(pid, a, 7)?;
    let (x, min) = (amount(d)?, d.u128()?);
    let t = now()?;
    ensure(a[0].is_signer() && a[2].address().as_ref() == b.vault, E::BadAccount)?;
    ensure(b.paused == 0, E::IsPaused)?;
    let v = load(b, &a[7..], t)?;
    // Equity at its higher estimate, so a deposit never takes from those already in.
    let e = vault_value(b, &v, true)?;
    ensure(e >= 0, E::VaultFull)?;
    ensure(e + x as i128 <= b.pool_cap.get() as i128, E::OverCap)?;
    let n = (x as i128 * (b.shares.get() as i128 + VS) / (e + 1)) as u128;
    ensure(n > 0 && n >= min, E::Slippage)?;
    transfer(&a[3], &a[2], &a[0], x as u64, None)?;
    let who = a[0].address();
    if a[4].is_data_empty() {
        let (k, bump) = Address::find_program_address(&[b"lp", who.as_ref()], pid);
        ensure(*a[4].address() == k, E::BadAccount)?;
        create_pda(&a[0], &a[4], Lp::LEN, Lp::LEN, pid, &[b"lp", who.as_ref(), &[bump]])?;
        let l = unsafe { &mut *(a[4].data_ptr() as *mut Lp) };
        l.disc = LP;
        l.owner = who.to_bytes();
    }
    let l = lp(pid, &a[4], &a[0])?;
    l.shares = W::of(l.shares.get() + n);
    l.since = I::of(t);
    b.shares = W::of(b.shares.get() + n);
    b.pool.add(x)?;
    log(10, &[who.as_ref(), &x.to_le_bytes(), &n.to_le_bytes()]);
    Ok(())
}
#[allow(clippy::mut_from_ref)]
fn lp<'a>(pid: &Address, x: &'a AccountView, who: &AccountView) -> R<&'a mut Lp> {
    ensure(x.owned_by(pid) && x.data_len() == Lp::LEN, E::BadAccount)?;
    let l = unsafe { &mut *(x.data_ptr() as *mut Lp) };
    ensure(l.disc == LP && who.is_signer() && who.address().as_ref() == l.owner, E::NotAllowed)?;
    Ok(l)
}

/// Pays at the lower estimate, down to what the open positions need. accounts: user (signer), book, vault, user USDC, position, token, pools
/// data: shares, least USDC
#[inline(never)]
fn lp_withdraw(pid: &Address, a: &[AccountView], d: &mut Rd) -> ProgramResult {
    let b = book(pid, a, 6)?;
    let (n, min) = (d.u128()?, d.u64()?);
    let t = now()?;
    let l = lp(pid, &a[4], &a[0])?;
    ensure(a[2].address().as_ref() == b.vault, E::BadAccount)?;
    ensure(n > 0 && n <= l.shares.get(), E::BadParam)?;
    ensure(t >= l.since.get() + HOLD, E::Held)?;
    let v = load(b, &a[6..], t)?;
    let e = vault_value(b, &v, false)?;
    ensure(e > 0, E::VaultFull)?;
    let x = i64_(i128::try_from(n).ok().ov()?.checked_mul(e).ov()? / (b.shares.get() as i128 + VS))?;
    ensure(x > 0 && x as u64 >= min, E::Slippage)?;
    let (_, expo, oi) = vault_now(b);
    let left = e - x as i128;
    ensure(left * b.expo as i128 >= expo * 10_000 && left * 10_000 >= oi * b.buffer as i128, E::VaultFull)?;
    l.shares = W::of(l.shares.get() - n);
    b.shares = W::of(b.shares.get() - n);
    b.pool.add(-x)?;
    transfer(&a[2], &a[3], &a[1], x as u64, Some(b.bump))?;
    log(11, &[a[0].address().as_ref(), &x.to_le_bytes(), &n.to_le_bytes()]);
    Ok(())
}

// ===================================================================== buy and burn

/// Moves the protocol's share of the fees to the pot. accounts: anyone, book, vault, pot, token
#[inline(never)]
fn sweep_pot(pid: &Address, a: &[AccountView]) -> ProgramResult {
    let b = book(pid, a, 5)?;
    ensure(a[2].address().as_ref() == b.vault && a[3].address().as_ref() == b.pot, E::BadAccount)?;
    let x = b.due.get();
    ensure(x > 0, E::Nothing)?;
    b.due = U::of(0);
    transfer(&a[2], &a[3], &a[1], x, Some(b.bump))
}

/// Tokens asked per USDC now, Q64.64. Halves every hour, in a straight line within the hour.
fn burn_rate(b: &Book, t: i64) -> u128 {
    let dt = t - b.start_time.get();
    let h = dt / HALF_LIFE;
    if h > 100 {
        return 0;
    }
    let r = b.start_rate.get() >> h;
    r - r * (dt % HALF_LIFE) as u128 / (2 * HALF_LIFE) as u128
}

/// Starts the clock of the next sale of the pot. Anyone may call it. accounts: anyone, book, pot
#[inline(never)]
fn burn_open(pid: &Address, a: &[AccountView]) -> ProgramResult {
    let b = book(pid, a, 3)?;
    ensure(b.token != [0; 32] && a[2].address().as_ref() == b.pot, E::NoSale)?;
    ensure(b.start_time.get() == 0, E::Done)?;
    ensure(token_amount(&a[2])? >= MIN_LOT, E::LotTooSmall)?;
    b.start_time = I::of(now()?);
    Ok(())
}

/// Takes the whole pot for tokens that are burned at once. accounts: buyer, book, pot, buyer USDC, token mint, buyer token, token's program, token
/// data: sale number, least USDC, most tokens
#[inline(never)]
fn burn_buy(pid: &Address, a: &[AccountView], d: &mut Rd) -> ProgramResult {
    let b = book(pid, a, 8)?;
    let (sale, min, max) = (d.u64()?, d.u64()?, d.u64()?);
    ensure(a[0].is_signer() && a[2].address().as_ref() == b.pot && a[4].address().as_ref() == b.token && (*a[6].address() == TOKEN || *a[6].address() == T22), E::BadAccount)?;
    ensure(b.start_time.get() != 0, E::NoSale)?;
    ensure(sale == b.sales.get(), E::WrongSale)?;
    let (lot, r) = (token_amount(&a[2])?, burn_rate(b, now()?));
    ensure(lot >= min, E::LotTooSmall)?;
    let tokens = u64::try_from(mulq(lot as u128, r).ov()?).ok().ov()?;
    ensure(tokens <= max, E::TooExpensive)?;
    b.start_rate = W::of((r * 2).clamp(MIN_START, MAX_START));
    b.start_time = I::of(0);
    b.sales.add(1)?;
    b.sold.add(lot)?;
    b.burned.add(tokens)?;
    burn(a[6].address(), &a[4], &a[5], &a[0], tokens)?;
    transfer(&a[2], &a[3], &a[1], lot, Some(b.bump))?;
    log(11, &[a[0].address().as_ref(), &tokens.to_le_bytes(), &lot.to_le_bytes(), &sale.to_le_bytes()]);
    Ok(())
}

// ===================================================================== setup and governance

/// Only the program's upgrade authority can create the book, so nobody can take it first.
/// accounts: authority (signer), book, vault, pot, USDC mint, program data, system, token
#[inline(never)]
fn init(pid: &Address, a: &[AccountView]) -> ProgramResult {
    ensure(a.len() >= 8 && a[0].is_signer(), E::BadAccount)?;
    let (pd, _) = Address::find_program_address(&[pid.as_ref()], &LOADER);
    ensure(*a[5].address() == pd && a[5].owned_by(&LOADER) && *a[4].address() == USDC, E::BadAccount)?;
    let p = bytes(&a[5]);
    ensure(p.len() > 45 && p[0] == 3 && p[12] == 1 && p[13..45] == a[0].address().as_ref()[..], E::NotAllowed)?;
    let (book, bump) = Address::find_program_address(&[b"book"], pid);
    let (vault, vb) = Address::find_program_address(&[b"vault"], pid);
    let (pot, pb) = Address::find_program_address(&[b"pot"], pid);
    ensure(*a[1].address() == book && *a[2].address() == vault && *a[3].address() == pot, E::BadAccount)?;
    ensure(a[1].is_data_empty(), E::Done)?;
    create_pda(&a[0], &a[1], Book::LEN, Book::LEN, pid, &[b"book", &[bump]])?;
    for (i, seed, b) in [(2usize, &b"vault"[..], vb), (3, &b"pot"[..], pb)] {
        create_pda(&a[0], &a[i], 165, 165, &TOKEN, &[seed, &[b]])?;
        init_token_account(&a[i], &a[4], &book)?;
    }
    let b = unsafe { &mut *(a[1].data_ptr() as *mut Book) };
    b.disc = BOOK;
    b.bump = bump;
    let k = a[0].address().to_bytes();
    b.owner = k;
    b.guardian = k;
    b.keeper = k;
    b.vault = vault.to_bytes();
    b.pot = pot.to_bytes();
    b.expo = 10_000;
    b.protocol = 2_000;
    b.buffer = 100;
    b.pack_cap = U::of(2_000_000_000);
    b.pool_cap = U::of(50_000_000_000);
    b.start_rate = W::of(ONE * 1_000_000);
    Ok(())
}

/// Owner only. Before the setup is closed: directly. After: the same instruction data must have been proposed 48 hours ago.
/// The proposal account is the last one of the instruction.
#[inline(never)]
fn gov(pid: &Address, b: &Book, a: &[AccountView], data: &[u8]) -> ProgramResult {
    ensure(a[0].is_signer() && a[0].address().as_ref() == b.owner, E::NotAllowed)?;
    if b.setup_done == 0 {
        return Ok(());
    }
    let p = a.last().ok_or(E::NotAllowed)?;
    ensure(p.owned_by(pid) && p.data_len() == Prop::LEN, E::NotAllowed)?;
    let x = unsafe { &*(p.data_ptr() as *const Prop) };
    ensure(x.disc == PROP && x.hash == sha256(data), E::NotAllowed)?;
    ensure(now()? >= x.eta.get(), E::Early)?;
    close(p, &a[0]);
    Ok(())
}

fn guardian(b: &Book, a: &[AccountView]) -> bool {
    a[0].is_signer() && (a[0].address().as_ref() == b.guardian || a[0].address().as_ref() == b.owner)
}

/// accounts: owner, book, proposal, system. data: sha256 of the instruction data to run later
#[inline(never)]
fn propose(pid: &Address, a: &[AccountView], d: &mut Rd) -> ProgramResult {
    let b = book(pid, a, 4)?;
    ensure(a[0].is_signer() && a[0].address().as_ref() == b.owner, E::NotAllowed)?;
    let h: [u8; 32] = d.take(32)?.try_into().map_err(|_| E::BadParam)?;
    let (k, bump) = Address::find_program_address(&[b"prop", &h], pid);
    ensure(*a[2].address() == k && a[2].is_data_empty(), E::BadAccount)?;
    create_pda(&a[0], &a[2], Prop::LEN, Prop::LEN, pid, &[b"prop", &h, &[bump]])?;
    let x = unsafe { &mut *(a[2].data_ptr() as *mut Prop) };
    x.disc = PROP;
    x.hash = h;
    x.eta = I::of(now()? + DELAY);
    log(40, &[&h, &x.eta.get().to_le_bytes()]);
    Ok(())
}

/// accounts: owner or guardian, book, proposal
#[inline(never)]
fn propose_cancel(pid: &Address, a: &[AccountView]) -> ProgramResult {
    let b = book(pid, a, 3)?;
    ensure(guardian(b, a), E::NotAllowed)?;
    ensure(a[2].owned_by(pid) && a[2].data_len() == Prop::LEN && bytes(&a[2])[0] == PROP, E::BadAccount)?;
    close(&a[2], &a[0]);
    Ok(())
}

#[inline(never)]
fn close_setup(pid: &Address, a: &[AccountView]) -> ProgramResult {
    let b = book(pid, a, 2)?;
    ensure(a[0].is_signer() && a[0].address().as_ref() == b.owner, E::NotAllowed)?;
    b.setup_done = 1;
    Ok(())
}

/// Reads the two mints of a pool. Returns (asset mint, asset decimals, 1 when USDC is the first token of the pool).
fn pool_side(p: &AccountView, o: &AccountView) -> R<([u8; 32], u8, u8)> {
    ensure(p.owned_by(&CLMM) && o.owned_by(&CLMM) && p.data_len() >= 273 && o.data_len() >= OBS0 + 100 * OBS, E::BadAccount)?;
    let (x, y) = (bytes(p), bytes(o));
    ensure(x[201..233] == o.address().as_ref()[..] && y[19..51] == p.address().as_ref()[..], E::BadAccount)?;
    let u = USDC.to_bytes();
    if x[105..137] == u {
        Ok((x[73..105].try_into().unwrap(), x[233], 0))
    } else {
        ensure(x[73..105] == u, E::BadAccount)?;
        Ok((x[105..137].try_into().unwrap(), x[234], 1))
    }
}

/// Reads what `list_market` and `set_market` share: depth, cap, open interest cap, leverage, maintenance, taker and crossing fees,
/// funding, band, average, least liquidity.
#[inline(never)]
fn terms(m: &mut Market, d: &mut Rd) -> R<()> {
    m.depth = U::of(d.u64()?);
    m.cap = U::of(d.u64()?);
    m.oi_cap = U::of(d.u64()?);
    m.lev = d.u16()?;
    m.mmr = d.u16()?;
    m.taker = d.u16()?;
    m.cross = d.u16()?;
    m.funding = d.u16()?;
    m.band = d.u16()?;
    m.twap = d.u16()?;
    m.min_liq = W::of(d.u128()?);
    ensure(
        m.depth.get() >= m.cap.get() && m.cap.get() > 0 && m.oi_cap.get() >= m.cap.get() && m.oi_cap.get() < 1 << 60
            && (100..=2_000).contains(&m.lev) && m.mmr > 0 && (m.mmr as u32) * (m.lev as u32) < 1_000_000
            && m.taker > 0 && m.taker <= 100 && m.cross <= m.taker && m.funding <= 1_000
            && (20..=1_000).contains(&m.band) && (60..=1_200).contains(&m.twap),
        E::BadParam,
    )
}

/// accounts: owner, book, pool, observation, [proposal]
#[inline(never)]
fn list_market(pid: &Address, a: &[AccountView], d: &mut Rd, data: &[u8]) -> ProgramResult {
    let b = book(pid, a, 4)?;
    gov(pid, b, a, data)?;
    let (symbol, pool, stock) = (d.take(8)?, d.take(32)?, d.u8()?);
    let i = b.n_markets as usize;
    ensure(i < MARKETS && *pool == a[2].address().as_ref()[..] && b.markets[..i].iter().all(|m| m.pool != *pool), E::BadParam)?;
    let (mint, dec, inv) = pool_side(&a[2], &a[3])?;
    let m = &mut b.markets[i];
    m.symbol.copy_from_slice(symbol);
    m.pool.copy_from_slice(pool);
    m.obs = a[3].address().to_bytes();
    m.mint = mint;
    m.decimals = dec;
    m.invert = inv;
    m.stock = stock;
    terms(m, d)?;
    let t = now()?;
    let x = price(m, &a[2..4], t)?;
    ensure(x.ok, E::Unsettled)?;
    m.mark = I::of(x.mark);
    m.mark_at = I::of(t);
    m.fund_at = I::of(t);
    b.n_markets += 1;
    Ok(())
}

/// accounts: owner, book, [proposal]
#[inline(never)]
fn set_market(pid: &Address, a: &[AccountView], d: &mut Rd, data: &[u8]) -> ProgramResult {
    let b = book(pid, a, 2)?;
    gov(pid, b, a, data)?;
    let i = d.u8()?;
    ensure(i < b.n_markets, E::Unknown)?;
    let m = &mut b.markets[i as usize];
    accrue(m, now()?)?;
    terms(m, d)
}

/// Moves a market to another pool of the same asset, when liquidity moved there. accounts: owner, book, pool, observation, [proposal]
#[inline(never)]
fn set_pool(pid: &Address, a: &[AccountView], d: &mut Rd, data: &[u8]) -> ProgramResult {
    let b = book(pid, a, 4)?;
    gov(pid, b, a, data)?;
    let (i, pool, liq) = (d.u8()?, d.take(32)?, d.u128()?);
    ensure(i < b.n_markets && *pool == a[2].address().as_ref()[..], E::BadParam)?;
    let (mint, dec, inv) = pool_side(&a[2], &a[3])?;
    let m = &mut b.markets[i as usize];
    ensure(mint == m.mint && dec == m.decimals, E::BadParam)?;
    m.pool.copy_from_slice(pool);
    m.obs = a[3].address().to_bytes();
    m.invert = inv;
    m.min_liq = W::of(liq);
    ensure(price(m, &a[2..4], now()?)?.ok, E::Unsettled)
}

/// accounts: owner, book, [proposal]. data: exposure, protocol share, buffer, most cash in a pack, most equity in the vault
#[inline(never)]
fn set_risk(pid: &Address, a: &[AccountView], d: &mut Rd, data: &[u8]) -> ProgramResult {
    let b = book(pid, a, 2)?;
    gov(pid, b, a, data)?;
    let (expo, protocol, buffer, pack, pool) = (d.u16()?, d.u16()?, d.u16()?, d.u64()?, d.u64()?);
    ensure((100..=30_000).contains(&expo) && protocol <= 5_000 && (50..=5_000).contains(&buffer) && pack < 1 << 60 && pool < 1 << 60, E::BadParam)?;
    b.expo = expo;
    b.protocol = protocol;
    b.buffer = buffer;
    b.pack_cap = U::of(pack);
    b.pool_cap = U::of(pool);
    Ok(())
}

#[inline(never)]
fn set_roles(pid: &Address, a: &[AccountView], d: &mut Rd, data: &[u8]) -> ProgramResult {
    let b = book(pid, a, 2)?;
    gov(pid, b, a, data)?;
    b.owner.copy_from_slice(d.take(32)?);
    b.guardian.copy_from_slice(d.take(32)?);
    b.keeper.copy_from_slice(d.take(32)?);
    Ok(())
}

/// kind 0 everything, 1 a market. A pause stops new positions and deposits only: closing and withdrawing always stay open.
#[inline(never)]
fn set_pause(pid: &Address, a: &[AccountView], d: &mut Rd, data: &[u8]) -> ProgramResult {
    let b = book(pid, a, 2)?;
    let (kind, i, on) = (d.u8()?, d.u8()? as usize, d.u8()?);
    ensure(on < 2, E::BadParam)?;
    if !(on == 1 && guardian(b, a)) {
        gov(pid, b, a, data)?;
    }
    match kind {
        0 => b.paused = on,
        1 if i < b.n_markets as usize => b.markets[i].paused = on,
        _ => return Err(E::Unknown.into()),
    }
    Ok(())
}

/// Links the project token, once. accounts: owner, book, token mint
#[inline(never)]
fn set_token(pid: &Address, a: &[AccountView]) -> ProgramResult {
    let b = book(pid, a, 3)?;
    ensure(a[0].is_signer() && a[0].address().as_ref() == b.owner, E::NotAllowed)?;
    ensure(b.token == [0; 32], E::Done)?;
    ensure((a[2].owned_by(&TOKEN) || a[2].owned_by(&T22)) && *a[2].address() != USDC && a[2].data_len() >= 82, E::BadParam)?;
    b.token = a[2].address().to_bytes();
    Ok(())
}

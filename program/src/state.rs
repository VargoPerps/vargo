//! Accounts of the program. Plain structs over the account data, every number on its natural 8 byte boundary, no hidden padding.
use crate::{ensure, E, R};
use pinocchio::{AccountView, Address};

pub const BOOK: u8 = 1;
pub const PACK: u8 = 2;
pub const LP: u8 = 3;
pub const PROP: u8 = 4;
pub const AGENT: u8 = 5;
pub const MARKETS: usize = 12;
/// markets one pack can hold at once
pub const SLOTS: usize = 6;
pub const RUNNERS: usize = 16;
/// rounds of one market kept at once
pub const RING: usize = 6;
pub const NONE: u8 = 255;

pub const ACTIVE: u8 = 1;
pub const HALVED: u8 = 2;
pub const CUT: u8 = 3;

/// 128 bit numbers kept as two words: account data is aligned on 8 bytes, not 16.
macro_rules! wide {
    ($n:ident, $t:ty) => {
        #[repr(C)]
        #[derive(Clone, Copy)]
        pub struct $n([u64; 2]);
        impl $n {
            #[inline(always)]
            pub fn of(x: $t) -> Self {
                $n([x as u64, (x >> 64) as u64])
            }
            #[inline(always)]
            pub fn get(&self) -> $t {
                ((self.0[1] as u128) << 64 | self.0[0] as u128) as $t
            }
        }
    };
}
wide!(W, u128);
wide!(S, i128);
macro_rules! num {
    ($n:ident, $t:ty) => {
        #[repr(transparent)]
        #[derive(Clone, Copy)]
        pub struct $n($t);
        impl $n {
            #[inline(always)]
            pub fn of(x: $t) -> Self {
                $n(x)
            }
            #[inline(always)]
            pub fn get(&self) -> $t {
                self.0
            }
            #[inline(never)]
            pub fn add(&mut self, x: $t) -> R<()> {
                self.0 = self.0.checked_add(x).ok_or(E::Overflow)?;
                Ok(())
            }
        }
    };
}
num!(U, u64);
num!(I, i64);

/// A position. `size` in 1e-8 of the asset, `quote` the USDC spent (negative) or received, so
/// result = quote + size x price - funding. 32 bytes.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Pos {
    pub size: I,
    pub quote: I,
    pub f0: S,
}

/// A crossing round of one market. 16 bytes.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Round {
    pub id: I,
    pub count: u16,
    pub done: u8,
    _p: [u8; 5],
}

/// A market: one concentrated liquidity pool of an asset against USDC. 344 bytes.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Market {
    pub pool: [u8; 32],
    pub obs: [u8; 32],
    pub mint: [u8; 32],
    pub symbol: [u8; 8],
    pub min_liq: W,
    /// USDC of skew that moves the vault's price by 100%
    pub depth: U,
    /// most USDC of net exposure the vault takes here
    pub cap: U,
    /// most USDC of open interest
    pub oi_cap: U,
    /// sum of the packs' net sizes. The vault holds the opposite
    pub skew: I,
    /// sum of the packs' quotes
    pub quote: I,
    /// sum of the packs' absolute net sizes
    pub oi: U,
    pub fund: S,
    /// sum of size x f0
    pub sf: S,
    pub fund_at: I,
    pub mark: I,
    pub mark_at: I,
    /// x100: 1000 is 10x
    pub lev: u16,
    pub mmr: u16,
    pub taker: u16,
    pub cross: u16,
    /// basis points a day when the skew is at its cap
    pub funding: u16,
    pub band: u16,
    pub twap: u16,
    pub decimals: u8,
    pub invert: u8,
    pub paused: u8,
    pub stock: u8,
    _p: [u8; 6],
    pub rounds: [Round; RING],
}

#[repr(C)]
pub struct Book {
    pub disc: u8,
    pub bump: u8,
    pub paused: u8,
    pub setup_done: u8,
    pub n_markets: u8,
    _p: [u8; 3],
    /// most net exposure of the vault, in basis points of its equity
    pub expo: u16,
    /// share of every fee that buys and burns the token
    pub protocol: u16,
    /// least equity of the vault, in basis points of the open interest
    pub buffer: u16,
    _q: u16,
    pub owner: [u8; 32],
    pub guardian: [u8; 32],
    pub keeper: [u8; 32],
    pub vault: [u8; 32],
    pub pot: [u8; 32],
    pub token: [u8; 32],
    /// USDC in the vault account = cash + pool + due
    pub cash: I,
    pub pool: I,
    pub due: U,
    pub shares: W,
    pub pack_cap: U,
    pub pool_cap: U,
    pub volume: U,
    pub crossed: U,
    pub trades: U,
    pub fees: U,
    pub bad_debt: U,
    pub packs: U,
    pub start_rate: W,
    pub start_time: I,
    pub sales: U,
    pub sold: U,
    pub burned: U,
    /// chain of the trace roots: sha256(previous, root)
    pub traces: [u8; 32],
    pub trace_n: U,
    pub markets: [Market; MARKETS],
}
impl Book {
    pub const LEN: usize = core::mem::size_of::<Book>();
}

/// One agent's seat in a pack. 320 bytes.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Runner {
    pub agent: [u8; 32],
    pub until: I,
    pub budget: U,
    pub realized: I,
    pub hwm: I,
    pub fee_hwm: I,
    pub last_fee: I,
    pub mask: u32,
    pub lev: u16,
    pub soft: u16,
    pub hard: u16,
    pub perf: u16,
    pub state: u8,
    /// the queued order: its market, 1 when the rest may go to the vault, its round (0: no order)
    pub o_market: u8,
    pub o_rest: u8,
    pub _p: u8,
    pub round: I,
    pub o_size: I,
    pub o_limit: I,
    pub o_margin: I,
    pub pos: [Pos; SLOTS],
}
impl Runner {
    pub const LEN: usize = core::mem::size_of::<Runner>();
}

/// One owner's margin account, followed by its runners. 280 bytes.
#[repr(C)]
pub struct Pack {
    pub disc: u8,
    pub bump: u8,
    pub n: u8,
    _p: u8,
    pub index: u16,
    _q: u16,
    pub owner: [u8; 32],
    pub cash: I,
    pub net_in: I,
    /// margin kept for queued orders
    pub pending: I,
    pub paid: I,
    pub since: I,
    pub slots: [u8; SLOTS],
    _r: [u8; 2],
    pub real: [Pos; SLOTS],
}
impl Pack {
    pub const LEN: usize = core::mem::size_of::<Pack>();
    #[inline(never)]
    pub fn slot(&self, m: usize) -> Option<usize> {
        self.slots.iter().position(|&s| s as usize == m)
    }
    #[inline(never)]
    pub fn slot_or_new(&mut self, m: usize) -> R<usize> {
        if let Some(i) = self.slot(m) {
            return Ok(i);
        }
        let i = self.slot(NONE as usize).ok_or(E::NoSlot)?;
        self.slots[i] = m as u8;
        Ok(i)
    }
    #[inline(never)]
    pub fn flat(&self) -> bool {
        self.real.iter().all(|p| p.size.get() == 0)
    }
}
const _: () = assert!(core::mem::size_of::<Market>() == 344 && Runner::LEN == 320 && Pack::LEN == 280 && Book::LEN == 400 + 344 * MARKETS);

#[repr(C)]
pub struct Lp {
    pub disc: u8,
    _p: [u8; 7],
    pub owner: [u8; 32],
    pub shares: W,
    pub since: I,
}
impl Lp {
    pub const LEN: usize = core::mem::size_of::<Lp>();
}

#[repr(C)]
pub struct Prop {
    pub disc: u8,
    _p: [u8; 7],
    pub hash: [u8; 32],
    pub eta: I,
}
impl Prop {
    pub const LEN: usize = core::mem::size_of::<Prop>();
}

/// An agent that offers its services. Its record is read from its fills, never from here.
#[repr(C)]
pub struct Agent {
    pub disc: u8,
    _p: u8,
    pub fee: u16,
    _q: [u8; 4],
    pub key: [u8; 32],
    pub at: I,
    pub name: [u8; 32],
    pub link: [u8; 96],
}
impl Agent {
    pub const LEN: usize = core::mem::size_of::<Agent>();
}

/// The book is the second account of every instruction. Only `init` creates it, at one address, so its owner and its first
/// byte are enough to know it.
#[allow(clippy::mut_from_ref)]
#[inline(never)]
pub fn book<'a>(pid: &Address, a: &'a [AccountView], n: usize) -> R<&'a mut Book> {
    ensure(a.len() >= n, E::BadAccount)?;
    ensure(a[1].owned_by(pid) && a[1].data_len() == Book::LEN, E::BadAccount)?;
    let b = unsafe { &mut *(a[1].data_ptr() as *mut Book) };
    ensure(b.disc == BOOK, E::BadAccount)?;
    Ok(b)
}

#[allow(clippy::mut_from_ref)]
#[inline(never)]
pub fn pack<'a>(pid: &Address, x: &'a AccountView) -> R<(&'a mut Pack, &'a mut [Runner])> {
    ensure(x.owned_by(pid) && x.data_len() >= Pack::LEN, E::BadAccount)?;
    let k = unsafe { &mut *(x.data_ptr() as *mut Pack) };
    ensure(k.disc == PACK && x.data_len() == Pack::LEN + k.n as usize * Runner::LEN, E::BadAccount)?;
    let r = unsafe { core::slice::from_raw_parts_mut((x.data_ptr() as *mut u8).add(Pack::LEN) as *mut Runner, k.n as usize) };
    Ok((k, r))
}

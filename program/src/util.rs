//! Readers, logs and calls to the system and token programs.
use crate::{ensure, E, R};
use pinocchio::{
    cpi::{invoke_signed_unchecked, CpiAccount, Seed, Signer},
    instruction::{InstructionAccount, InstructionView},
    sysvars::{clock::Clock, rent::Rent, Sysvar},
    AccountView, Address,
};

pub const CLMM: Address = Address::from_str_const("CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK");
pub const TOKEN: Address = Address::from_str_const("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
pub const T22: Address = Address::from_str_const("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
pub const USDC: Address = Address::from_str_const("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
pub const LOADER: Address = Address::from_str_const("BPFLoaderUpgradeab1e11111111111111111111111");
pub const SYSTEM: Address = Address::new_from_array([0; 32]);
/// Observation account: first entry and size of an entry
pub const OBS0: usize = 51;
pub const OBS: usize = 44;

pub struct Rd<'a>(pub &'a [u8]);
impl<'a> Rd<'a> {
    #[inline(never)]
    pub fn take(&mut self, n: usize) -> R<&'a [u8]> {
        ensure(self.0.len() >= n, E::BadParam)?;
        let (x, y) = self.0.split_at(n);
        self.0 = y;
        Ok(x)
    }
    pub fn u8(&mut self) -> R<u8> {
        Ok(self.take(1)?[0])
    }
    #[inline(never)]
    pub fn u16(&mut self) -> R<u16> {
        Ok(u16::from_le_bytes(self.take(2)?.try_into().unwrap()))
    }
    #[inline(never)]
    pub fn u64(&mut self) -> R<u64> {
        Ok(rd64(self.take(8)?, 0))
    }
    #[inline(never)]
    pub fn i64(&mut self) -> R<i64> {
        Ok(self.u64()? as i64)
    }
    #[inline(never)]
    pub fn u32(&mut self) -> R<u32> {
        Ok(rd32(self.take(4)?, 0))
    }
    #[inline(never)]
    pub fn u128(&mut self) -> R<u128> {
        Ok(rd128(self.take(16)?, 0))
    }
    /// one length byte, then the text
    #[inline(never)]
    pub fn str(&mut self) -> R<&'a [u8]> {
        let n = self.u8()? as usize;
        ensure(n <= 96, E::BadParam)?;
        self.take(n)
    }
}
#[inline(never)]
pub fn rd32(d: &[u8], o: usize) -> u32 {
    u32::from_le_bytes(d[o..o + 4].try_into().unwrap())
}
#[inline(never)]
pub fn rd64(d: &[u8], o: usize) -> u64 {
    u64::from_le_bytes(d[o..o + 8].try_into().unwrap())
}
#[inline(never)]
pub fn rd128(d: &[u8], o: usize) -> u128 {
    u128::from_le_bytes(d[o..o + 16].try_into().unwrap())
}
#[inline(always)]
pub fn bytes(a: &AccountView) -> &[u8] {
    unsafe { a.borrow_unchecked() }
}
pub fn now() -> R<i64> {
    Ok(Clock::get()?.unix_timestamp)
}
pub fn token_amount(a: &AccountView) -> R<u64> {
    ensure(a.owned_by(&TOKEN) && a.data_len() == 165, E::BadAccount)?;
    Ok(rd64(bytes(a), 64))
}

pub fn sha256(d: &[u8]) -> [u8; 32] {
    #[cfg(target_os = "solana")]
    {
        let mut h = [0u8; 32];
        let v = [d];
        unsafe { pinocchio::syscalls::sol_sha256(v.as_ptr() as *const u8, 1, h.as_mut_ptr()) };
        h
    }
    #[cfg(not(target_os = "solana"))]
    {
        let _ = d;
        [0; 32]
    }
}

/// One event: a tag, then the parts one after the other. The Worker reads them from the transaction logs.
#[inline(never)]
pub fn log(tag: u8, parts: &[&[u8]]) {
    let mut b = [0u8; 200];
    b[0] = tag;
    let mut n = 1;
    for p in parts {
        b[n..n + p.len()].copy_from_slice(p);
        n += p.len();
    }
    #[cfg(target_os = "solana")]
    {
        let v = [&b[..n]];
        unsafe { pinocchio::syscalls::sol_log_data(v.as_ptr() as *const u8, 1) };
    }
}

/// Moves every lamport of an account of ours and closes it.
pub fn close(x: &AccountView, to: &AccountView) {
    let (mut x, mut to) = (x.clone(), to.clone());
    to.set_lamports(to.lamports() + x.lamports());
    x.set_lamports(0);
    unsafe { x.close_unchecked() };
}

/// accounts: (account, writable, signer)
#[inline(always)]
fn call<const N: usize>(program: &Address, a: [(&AccountView, bool, bool); N], data: &[u8], signers: &[Signer]) {
    let metas: [InstructionAccount; N] = core::array::from_fn(|i| InstructionAccount::new(a[i].0.address(), a[i].1, a[i].2));
    let views: [CpiAccount; N] = core::array::from_fn(|i| CpiAccount::from(a[i].0));
    // A failed call stops the whole transaction. The book is the only account of ours passed along, read only, and it is
    // never read by the callee.
    unsafe { invoke_signed_unchecked(&InstructionView { program_id: program, accounts: &metas, data }, &views, signers) }
}

/// Creates an account at a program address with `len` bytes and the rent of `rent_len`. Lamports sent there before do not block it.
#[inline(never)]
pub fn create_pda(payer: &AccountView, x: &AccountView, len: usize, rent_len: usize, owner: &Address, seeds: &[&[u8]]) -> R<()> {
    ensure(payer.is_signer(), E::NotAllowed)?;
    let need = Rent::get()?.try_minimum_balance(rent_len)?;
    let s: [Seed; 4] = core::array::from_fn(|i| Seed::from(*seeds.get(i).unwrap_or(&&[][..])));
    let sg = [Signer::from(&s[..seeds.len()])];
    let mut d = [0u8; 52];
    if x.lamports() == 0 {
        d[4..12].copy_from_slice(&need.to_le_bytes());
        d[12..20].copy_from_slice(&(len as u64).to_le_bytes());
        d[20..].copy_from_slice(owner.as_ref());
        call(&SYSTEM, [(payer, true, true), (x, true, true)], &d, &sg);
        return Ok(());
    }
    if x.lamports() < need {
        d[0] = 2;
        d[4..12].copy_from_slice(&(need - x.lamports()).to_le_bytes());
        call(&SYSTEM, [(payer, true, true), (x, true, false)], &d[..12], &[]);
    }
    d[0] = 8;
    d[4..12].copy_from_slice(&(len as u64).to_le_bytes());
    call(&SYSTEM, [(x, true, true)], &d[..12], &sg);
    d[0] = 1;
    d[4..36].copy_from_slice(owner.as_ref());
    call(&SYSTEM, [(x, true, true)], &d[..36], &sg);
    Ok(())
}

/// InitializeAccount3
pub fn init_token_account(x: &AccountView, mint: &AccountView, owner: &Address) -> R<()> {
    let mut d = [18u8; 33];
    d[1..].copy_from_slice(owner.as_ref());
    call(&TOKEN, [(x, true, false), (mint, false, false)], &d, &[]);
    Ok(())
}

/// USDC transfer. `bump`: the book signs.
#[inline(never)]
pub fn transfer(from: &AccountView, to: &AccountView, by: &AccountView, amount: u64, bump: Option<u8>) -> R<()> {
    if amount == 0 {
        return Ok(());
    }
    let mut d = [3u8; 9];
    d[1..].copy_from_slice(&amount.to_le_bytes());
    let bp = [bump.unwrap_or(0)];
    let s = [Seed::from(b"book"), Seed::from(&bp)];
    let sg = [Signer::from(&s)];
    call(&TOKEN, [(from, true, false), (to, true, false), (by, false, true)], &d, if bump.is_some() { &sg } else { &[] });
    Ok(())
}

#[inline(never)]
pub fn burn(program: &Address, mint: &AccountView, from: &AccountView, by: &AccountView, amount: u64) -> R<()> {
    let mut d = [8u8; 9];
    d[1..].copy_from_slice(&amount.to_le_bytes());
    call(program, [(from, true, false), (mint, true, false), (by, false, true)], &d, &[]);
    Ok(())
}

/// Lamports from a signer to any account.
pub fn pay(from: &AccountView, to: &AccountView, lamports: u64) {
    let mut d = [0u8; 12];
    d[0] = 2;
    d[4..].copy_from_slice(&lamports.to_le_bytes());
    call(&SYSTEM, [(from, true, true), (to, true, false)], &d, &[]);
}

// The program's rules in BigInt, rounding included (program/src/math.rs and engine.rs). The site, the keeper, the paper league and the tests use
// this file, so what is shown is what the program does.
export const ONE = 1n << 64n, MAX = (1n << 128n) - 1n, BPS = 10000n;
export const LOT = 10000000000n, FS = 100000000000000000000n, STEP = 5, CUTOFF = 2, GRACE = 20, CROSS_AVG = 30, RING = 6;
const MAX_PREMIUM = 50000000n, ONE9 = 1000000000n;
export const ACTIVE = 1, HALVED = 2, CUT = 3;

export const mulq = (a, b) => (a * b) >> 64n;
export const floor = (a, b) => { const q = a / b; return a % b < 0n ? q - 1n : q; };
export const ceil = (a, b) => -floor(-a, b);
export const abs = (x) => (x < 0n ? -x : x);
const min = (a, b) => (a < b ? a : b), max = (a, b) => (a > b ? a : b), clamp = (x, m) => max(-m, min(m, x));
export const grows = (a, b) => abs(b) > abs(a) || (a !== 0n && b !== 0n && a > 0n !== b > 0n);
export const notional = (size, price) => ceil(abs(size) * price, LOT);
export const feeOf = (size, price, bps) => ceil(abs(size) * price * BigInt(bps), LOT * BPS);

const TICK = [0xfffcb933bd6fb800n, 0xfff97272373d4000n, 0xfff2e50f5f657000n, 0xffe5caca7e10f000n, 0xffcb9843d60f7000n, 0xff973b41fa98e800n, 0xff2ea16466c9b000n, 0xfe5dee046a9a3800n, 0xfcbe86c7900bb000n, 0xf987a7253ac65800n, 0xf3392b0822bb6000n, 0xe7159475a2caf000n, 0xd097f3bdfd2f2000n, 0xa9f746462d9f8000n, 0x70d869a156f31c00n, 0x31be135f97ed3200n, 0x9aa508b5b85a500n, 0x5d6af8dedc582cn, 0x2216e584f5fan];
export function sqrtAtTick(tick) {
  const a = Math.abs(tick); let r = ONE;
  TICK.forEach((m, i) => { if ((a >> i) & 1) r = mulq(r, m); });
  return tick > 0 ? MAX / r : r;
}
/** Square root price to 1e-8 USD. */
export const toPrice = (s, dec) => (mulq(s, s) * 100n * 10n ** BigInt(dec)) >> 64n;
/** Tick sum of the pool at a moment, from its observations. null when the history is too short. */
export function tickSum(obs, index, tick, at) {
  let i = index, [ts, cum] = obs[i]; if (at >= ts) return cum + BigInt(tick) * BigInt(at - ts);
  for (let k = 0; k < 99; k++) { i = i === 0 ? 99 : i - 1; const [pt, pc] = obs[i]; if (pt === 0 || pt >= ts) return null; if (pt <= at) return pc + ((cum - pc) * BigInt(at - pt)) / BigInt(ts - pt); ts = pt; cum = pc; }
  return null;
}
export function average(m, obs, index, tick, end, w) {
  const a = tickSum(obs, index, tick, end), b = tickSum(obs, index, tick, end - w); if (a === null || b === null) return null;
  const s = sqrtAtTick(Number(floor(a - b, BigInt(w)))); return toPrice(m.invert ? MAX / s : s, m.decimals);
}
export const near = (a, b, band) => abs(a - b) * BPS <= BigInt(band) * min(a, b);

/** The market with its funding brought to `now`. */
export function accrued(m, now) {
  const dt = now - m.fundAt; if (dt <= 0) return m; let fund = m.fund;
  if (m.skew !== 0n && m.cap > 0n) fund += (m.mark * clamp((((m.skew * m.mark) / LOT) * 1000000n) / m.cap, 1000000n) * BigInt(m.funding) * BigInt(dt)) / 86400n;
  return { ...m, fund, fundAt: now };
}
/** Price of a fill of `d` against the vault. */
export function vaultPrice(m, px, d) {
  const base = d > 0n ? max(px.spot, px.mark) : min(px.spot, px.mark), usd = ((2n * m.skew + d) * px.mark) / (2n * LOT), prem = clamp((usd * ONE9) / (m.depth || 1n), MAX_PREMIUM), p = base * (ONE9 + prem);
  return d > 0n ? ceil(p, ONE9) : floor(p, ONE9);
}
const owed = (p, fund) => ceil(p.size * (fund - p.f0), FS);
export const result = (p, price, fund) => p.quote + floor(p.size * price, LOT) - owed(p, fund);
/** A position after a fill. */
export const shift = (p, fund, d, price) => ({ size: p.size + d, quote: p.quote - owed(p, fund) - ceil(d * price, LOT), f0: fund });

/** Equity and margins of a pack. px: market id -> prices. `safe`: at the worse of the two prices. */
export function risk(b, k, px, safe) {
  let eq = k.cash, im = 0n, mm = 0n, ok = true;
  k.real.forEach((p, i) => {
    if (p.size === 0n) return; const m = b.markets[k.slots[i]], y = px[k.slots[i]]; if (!y || !y.deep) { ok = false; return; }
    const at = !safe ? y.mark : p.size > 0n ? min(y.mark, y.spot) : max(y.mark, y.spot), n = notional(p.size, y.mark); eq += result(p, at, m.fund); im += ceil(n * 100n, BigInt(m.lev)); mm += ceil(n * BigInt(m.mmr), BPS);
  });
  return { eq, im, mm, ok };
}
/** Margin the same runners would need in separate accounts. */
export function grossMargin(b, k, px) { let g = 0n; for (const r of k.runners) r.pos.forEach((p, i) => { if (p.size !== 0n && px[k.slots[i]]) g += ceil(notional(p.size, px[k.slots[i]].mark) * 100n, BigInt(b.markets[k.slots[i]].lev)); }); return g; }
export function runnerEq(b, k, r, px) { let e = r.budget + r.realized; for (let i = 0; i < r.pos.length; i++) if (r.pos[i].size !== 0n) { const y = px[k.slots[i]]; if (!y || !y.deep) return null; e += result(r.pos[i], y.mark, b.markets[k.slots[i]].fund); } return e; }
export const stopAt = (hwm, bps) => hwm - (hwm * BigInt(bps)) / BPS;
export function vaultNow(b, marks) {
  let e = b.pool, x = 0n, o = 0n; for (const m of b.markets) { const p = marks && marks[m.id] && marks[m.id].deep ? marks[m.id].mark : m.mark; e -= m.quote + ceil(m.skew * p, LOT) - floor(m.skew * m.fund - m.sf, FS); x += notional(m.skew, p); o += (m.oi * p) / LOT; } return { equity: e, expo: x, oi: o };
}
export function vaultValue(b, px, up) {
  let e = b.pool; for (const m of b.markets) { const s = m.skew, y = px[m.id]; let w = 0n; if (s !== 0n) { if (!y || !y.ok) return null; const p = s > 0n === up ? min(y.spot, y.mark) : max(y.spot, y.mark), n = notional(s, y.mark); w = up ? floor(s * p, LOT) : ceil(s * p, LOT) + (n * n) / (2n * (m.depth || 1n)); } e -= m.quote + w - floor(s * m.fund - m.sf, FS); } return e;
}
/** Room left in a market, in USDC of notional: against the vault on each side, and for new open interest in a round. */
export function room(b, m, px) {
  const v = vaultNow(b, px), p = (px[m.id] && px[m.id].mark) || m.mark, used = notional(m.skew, p), most = min(m.cap, max(0n, (v.equity * BigInt(b.expo)) / BPS - (v.expo - used))), oi = max(0n, min(m.oiCap - (m.oi * p) / LOT, (v.equity * BPS) / BigInt(b.buffer) - v.oi));
  const side = (s) => { const same = m.skew === 0n || m.skew > 0n === (s > 0); return max(0n, same ? most - used : most + used); }; return { buy: min(side(1), oi), sell: min(side(-1), oi), cross: oi };
}

/** Every check the program runs before it accepts an order, in its order. Returns { error } with a program error name, or the result of the order. */
export function tryOrder(b, k, ri, mi, size, px, now, { reduce = false, cross = false } = {}) {
  const m = b.markets[mi], y = px[mi], r = k.runners[ri], bad = (error) => ({ error }); if (!m || !r) return bad("Unknown"); if (size === 0n) return bad("BadParam"); if (!y) return bad("Unsettled");
  if (now > r.until) return bad("Expired"); if (r.state !== ACTIVE && r.state !== HALVED) return bad("Closed"); const eq = runnerEq(b, k, r, px); if (eq === null) return bad("Unsettled"); if (eq <= stopAt(r.hwm, r.hard)) return bad("MustCut");
  const half = r.state === HALVED || eq <= stopAt(r.hwm, r.soft); let i = k.slots.indexOf(mi); if (i < 0) i = k.slots.indexOf(255); if (i < 0) return bad("NoSlot");
  const live = k.slots[i] === mi, s0 = live ? r.pos[i].size : 0n, n0 = live ? k.real[i].size : 0n, s1 = s0 + size, more = grows(s0, s1), moreNet = grows(n0, n0 + size); if (reduce && more) return bad("BadParam");
  if (more) {
    if (b.paused || m.paused) return bad("IsPaused"); if (!((r.mask >> mi) & 1)) return bad("MarketNotAllowed"); if (!y.ok) return bad("Unsettled");
    let g = notional(s1, y.mark); r.pos.forEach((p, j) => { if (k.slots[j] !== 255 && k.slots[j] !== mi && p.size !== 0n) g += notional(p.size, px[k.slots[j]].mark); }); let most = (r.budget * BigInt(r.lev)) / 100n; if (half) most /= 2n; if (g > most) return bad("OverBudget");
  }
  if ((moreNet || cross) && !y.ok) return bad("Unsettled"); const n = notional(size, y.mark), R = risk(b, k, px, true); if (!R.ok) return bad("Unsettled");
  if (cross) {
    if (r.order) return bad("Waiting"); if (n < 1000000n) return bad("BadParam"); const margin = !more && !moreNet && k.pending === 0n ? 0n : ceil(n * 100n, BigInt(m.lev)); if (margin && R.eq < R.im + k.pending + margin) return bad("Margin"); if (moreNet && n > room(b, m, px).cross) return bad("VaultFull"); return { margin, more, moreNet, equity: eq };
  }
  const price = vaultPrice(m, y, size), fee = feeOf(size, price, m.taker), ro = room(b, m, px);
  if (grows(m.skew, m.skew + size) && notional(m.skew + size, y.mark) > (size > 0n ? ro.buy : ro.sell) + (m.skew > 0n === size > 0n ? notional(m.skew, y.mark) : -notional(m.skew, y.mark))) return bad("VaultFull");
  if (more || moreNet) { const p = live ? k.real[i] : { size: 0n, quote: 0n, f0: 0n }, a = shift(p, m.fund, size, price), at = a.size > 0n ? min(y.mark, y.spot) : max(y.mark, y.spot), before = p.size === 0n ? 0n : result(p, p.size > 0n ? min(y.mark, y.spot) : max(y.mark, y.spot), m.fund), e = R.eq - before + result(a, at, m.fund) - fee, im = R.im - ceil(notional(p.size, y.mark) * 100n, BigInt(m.lev)) + ceil(notional(a.size, y.mark) * 100n, BigInt(m.lev)); if (e < im + k.pending) return bad("Margin"); }
  return { price, fee, more, moreNet, equity: eq };
}
export const roundOf = (t) => Math.floor((t + CUTOFF) / STEP), closeOf = (id) => (id + 1) * STEP;
export const num = (x, d) => Number(x) / 10 ** d;

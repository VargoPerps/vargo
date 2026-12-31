// VARGO SDK: account readers, instruction builders and the agent and owner clients. The site, the Worker, the agent package and the scripts all use it.
import { PublicKey, TransactionInstruction, SystemProgram, ComputeBudgetProgram, TransactionMessage, VersionedTransaction, AddressLookupTableAccount } from "@solana/web3.js";
import nacl from "tweetnacl"; import bs58 from "bs58";
import { USDC, CLMM, TOKEN, T22, ATA, LOADER } from "./chain.js";
import * as M from "./math.js";
export * from "./chain.js";
export { M };
export { PublicKey, VersionedTransaction, Keypair } from "@solana/web3.js";

const enc = new TextEncoder(), K = (x) => (x instanceof PublicKey ? x : new PublicKey(x));
export const pk = { usdc: K(USDC), clmm: K(CLMM), token: K(TOKEN), t22: K(T22), ata: K(ATA), loader: K(LOADER), system: SystemProgram.programId };
export const pda = (pid, ...seeds) => PublicKey.findProgramAddressSync(seeds.map((s) => (typeof s === "string" ? enc.encode(s) : s)), K(pid))[0];
export const ata = (mint, owner, program = pk.token) => PublicKey.findProgramAddressSync([K(owner).toBytes(), K(program).toBytes(), K(mint).toBytes()], pk.ata)[0];
const memo = new Map();
/** Fixed addresses of the program. */
export function addrs(pid) { const k = String(pid); if (!memo.has(k)) memo.set(k, { pid: K(pid), book: pda(pid, "book"), vault: pda(pid, "vault"), pot: pda(pid, "pot") }); return memo.get(k); }
export const packOf = (pid, owner, index = 0) => pda(pid, "pack", K(owner).toBytes(), new Uint8Array([index & 255, index >> 8]));
export const lpOf = (pid, owner) => pda(pid, "lp", K(owner).toBytes());
export const agentOf = (pid, key) => pda(pid, "agent", K(key).toBytes());

// ------------------------------------------------------------ readers
const view = (d) => new DataView(d.buffer, d.byteOffset, d.byteLength);
const b58 = (d, o) => new PublicKey(d.subarray(o, o + 32)).toBase58();
const r128 = (v, o) => v.getBigUint64(o, true) | (v.getBigUint64(o + 8, true) << 64n), s128 = (v, o) => BigInt.asIntN(128, r128(v, o));
const ZERO = SystemProgram.programId.toBase58(), text = (d) => new TextDecoder().decode(d).replace(/\0+$/, "");
const HEAD = 400, MK = 344, PH = 280, RL = 320, SLOTS = 6;
export function decodeBook(d) {
  const v = view(d), u16 = (o) => v.getUint16(o, true), u64 = (o) => v.getBigUint64(o, true), i64 = (o) => v.getBigInt64(o, true), key = (o) => { const s = b58(d, o); return s === ZERO ? null : s; };
  if (d[0] !== 1) throw new Error("not a book");
  const markets = Array.from({ length: d[4] }, (_, i) => {
    const o = HEAD + MK * i, u = (k) => u16(o + 224 + 2 * k);
    return { id: i, pool: b58(d, o), obs: b58(d, o + 32), mint: b58(d, o + 64), symbol: text(d.subarray(o + 96, o + 104)), minLiq: r128(v, o + 104), depth: u64(o + 120), cap: u64(o + 128), oiCap: u64(o + 136), skew: i64(o + 144), quote: i64(o + 152), oi: u64(o + 160), fund: s128(v, o + 168), sf: s128(v, o + 184), fundAt: Number(i64(o + 200)), mark: i64(o + 208), markAt: Number(i64(o + 216)), lev: u(0), mmr: u(1), taker: u(2), cross: u(3), funding: u(4), band: u(5), twap: u(6), decimals: d[o + 238], invert: d[o + 239] === 1, paused: d[o + 240] === 1, stock: d[o + 241] === 1, rounds: Array.from({ length: M.RING }, (_, k) => ({ id: Number(i64(o + 248 + 16 * k)), count: u16(o + 256 + 16 * k), done: d[o + 258 + 16 * k] === 1 })) };
  });
  return {
    paused: d[2] === 1, setupDone: d[3] === 1, expo: u16(8), protocol: u16(10), buffer: u16(12), owner: key(16), guardian: key(48), keeper: key(80), vault: key(112), pot: key(144), token: key(176),
    cash: i64(208), pool: i64(216), due: u64(224), shares: r128(v, 232), packCap: u64(248), poolCap: u64(256), volume: u64(264), crossed: u64(272), trades: u64(280), fees: u64(288), badDebt: u64(296), packs: u64(304), startRate: r128(v, 312), startTime: Number(i64(328)), sales: u64(336), sold: u64(344), burned: u64(352), traces: Array.from(d.subarray(360, 392), (x) => x.toString(16).padStart(2, "0")).join(""), traceN: u64(392), markets,
  };
}
export function decodePack(d) {
  const v = view(d), i64 = (o) => v.getBigInt64(o, true), u16 = (o) => v.getUint16(o, true), pos = (o) => Array.from({ length: SLOTS }, (_, i) => ({ size: i64(o + 32 * i), quote: i64(o + 32 * i + 8), f0: s128(v, o + 32 * i + 16) }));
  if (d[0] !== 2) throw new Error("not a pack");
  const runners = Array.from({ length: d[2] }, (_, i) => { const o = PH + RL * i, round = Number(i64(o + 96)); return { id: i, agent: b58(d, o), until: Number(i64(o + 32)), budget: i64(o + 40), realized: i64(o + 48), hwm: i64(o + 56), feeHwm: i64(o + 64), lastFee: Number(i64(o + 72)), mask: v.getUint32(o + 80, true), lev: u16(o + 84), soft: u16(o + 86), hard: u16(o + 88), perf: u16(o + 90), state: d[o + 92], order: round ? { round, market: d[o + 93], rest: d[o + 94] === 1, size: i64(o + 104), limit: i64(o + 112), margin: i64(o + 120) } : null, pos: pos(o + 128) }; });
  return { index: u16(4), owner: b58(d, 8), cash: i64(40), netIn: i64(48), pending: i64(56), paid: i64(64), since: Number(i64(72)), slots: Array.from(d.subarray(80, 86)), real: pos(88), runners };
}
export const decodeLp = (d) => { const v = view(d); return { owner: b58(d, 8), shares: r128(v, 40), since: Number(v.getBigInt64(56, true)) }; };
export const decodeAgent = (d) => { const v = view(d); return { fee: v.getUint16(2, true), key: b58(d, 8), at: Number(v.getBigInt64(40, true)), name: text(d.subarray(48, 80)), link: text(d.subarray(80, 176)) }; };
export const isPack = (a, pid) => !!a && a.owner === String(pid) && a.data[0] === 2;
export const tokenAmount = (d) => view(d).getBigUint64(64, true);
/** The prices of a market, exactly as the program reads them, in 1e-8 USD. null when the average cannot be known. */
export function readPrice(m, pool, obs, now) {
  const p = view(pool), o = view(obs), tick = p.getInt32(269, true), liq = r128(p, 237), s = r128(p, 253), ix = o.getUint16(17, true); if (!obs[8] || s === 0n || ix >= 100) return null;
  const list = Array.from({ length: 100 }, (_, i) => [o.getUint32(51 + 44 * i, true), o.getBigInt64(55 + 44 * i, true)]), last = list[ix][0], mark = M.average(m, list, ix, tick, now - last >= 15 ? now : last, m.twap); if (mark === null) return null;
  const spot = M.toPrice(m.invert ? M.MAX / s : s, m.decimals), deep = liq >= m.minLiq; return { spot, mark, deep, ok: deep && M.near(spot, mark, m.band), liq, seen: last, cross: (close) => M.average(m, list, ix, tick, close, M.CROSS_AVG) };
}
/** Tokenized stocks carry a multiplier (dividends, splits): the share price is the token price divided by it. */
export function multiplierOf(mintData, now) {
  if (mintData.length <= 166) return 1;
  const v = view(mintData);
  for (let o = 166; o + 4 <= mintData.length; ) { const t = v.getUint16(o, true), n = v.getUint16(o + 2, true); if (t === 0) break; if (t === 25) { const cur = v.getFloat64(o + 36, true), at = Number(v.getBigInt64(o + 44, true)), next = v.getFloat64(o + 52, true); return now >= at && next > 0 ? next : cur; } o += 4 + n; }
  return 1;
}
/** USDC units per 1e9 shares. */
export const sharePrice = (b, eq) => (1000000000n * (eq > 0n ? eq : 0n)) / (b.shares + 1000n);
export function burnRate(b, now) { if (!b.startTime) return 0n; const dt = now - b.startTime, h = Math.floor(dt / 3600); if (h > 100) return 0n; const r = b.startRate >> BigInt(h); return r - (r * BigInt(dt % 3600)) / 7200n; }

/** Events of a transaction, from its logs. */
export function parseEvents(pid, logs) {
  const out = [], stack = [], id = String(pid);
  for (const l of logs || []) {
    let m; if ((m = /^Program (\w+) invoke/.exec(l))) stack.push(m[1]); else if (/^Program \w+ (success|failed)/.test(l)) stack.pop();
    else if (l.startsWith("Program data: ") && stack[stack.length - 1] === id) { try { const e = event(Uint8Array.from(atob(l.slice(14).trim()), (c) => c.charCodeAt(0))); if (e) out.push(e); } catch {} }
  }
  return out;
}
export const KINDS = ["vault", "cross", "cut", "flatten", "liquidation"];
function event(d) {
  const v = view(d); let o = 1; const u8 = () => d[o++], key = () => ((o += 32), b58(d, o - 32)), hex = () => ((o += 32), Array.from(d.subarray(o - 32, o), (x) => x.toString(16).padStart(2, "0")).join("")), u16 = () => ((o += 2), v.getUint16(o - 2, true)), u32 = () => ((o += 4), v.getUint32(o - 4, true)), i64 = () => ((o += 8), v.getBigInt64(o - 8, true)), u128 = () => ((o += 16), r128(v, o - 16));
  switch (d[0]) {
    case 1: return { kind: "fill", pack: key(), agent: key(), runner: u8(), market: u8(), how: KINDS[u8()], size: i64(), price: i64(), fee: i64(), realized: i64() };
    case 2: return { kind: "queued", pack: key(), agent: key(), runner: u8(), market: u8(), rest: u8() === 1, round: Number(i64()), size: i64(), limit: i64() };
    case 3: return { kind: "round", market: u8(), orders: u8(), dropped: u8(), round: Number(i64()), price: i64(), matched: i64(), toVault: i64(), vaultPrice: i64() };
    case 4: return { kind: "opened", pack: key(), who: key() };
    case 5: return { kind: "funded", pack: key(), usdc: i64() };
    case 6: return { kind: "withdrawn", pack: key(), usdc: i64() };
    case 7: return { kind: "runner", pack: key(), agent: key(), runner: u8(), until: Number(i64()), budget: i64(), mask: u32(), lev: u16(), soft: u16(), hard: u16(), perf: u16() };
    case 8: return { kind: "state", pack: key(), agent: key(), runner: u8(), state: u8(), equity: i64() };
    case 9: return { kind: "liquidated", pack: key(), who: key(), equity: i64(), closed: i64(), fee: i64() };
    case 10: return { kind: "lp-in", who: key(), usdc: i64(), shares: u128() };
    case 11: return { kind: "lp-out", who: key(), usdc: i64(), shares: u128() };
    case 12: return { kind: "paid", pack: key(), agent: key(), runner: u8(), usdc: i64() };
    case 13: return { kind: "burn", who: key(), tokens: i64(), usdc: i64(), sale: Number(i64()) };
    case 14: return { kind: "traces", root: hex(), count: u32(), chain: hex() };
    case 15: return { kind: "listed", agent: key(), fee: u16() };
    default: return null;
  }
}

// ------------------------------------------------------------ writers
class Wr { constructor(tag) { this.b = [tag]; } u8(x) { this.b.push(Number(x) & 255); return this; } le(x, n) { let v = BigInt(x); for (let i = 0; i < n; i++) { this.b.push(Number(v & 255n)); v >>= 8n; } return this; } u16(x) { return this.le(x, 2); } u32(x) { return this.le(x, 4); } u64(x) { return this.le(x, 8); } u128(x) { return this.le(x, 16); } raw(x) { for (const y of x) this.b.push(y); return this; } str(s) { const x = enc.encode(s); return this.u8(x.length).raw(x); } done() { return Uint8Array.from(this.b); } }
export const data = (tag) => new Wr(tag);
const w = (k) => ({ pubkey: K(k), isSigner: false, isWritable: true }), r = (k) => ({ pubkey: K(k), isSigner: false, isWritable: false }), sw = (k) => ({ pubkey: K(k), isSigner: true, isWritable: true });
export const ix = (pid, keys, d) => new TransactionInstruction({ programId: K(pid), keys, data: Buffer.from(d instanceof Wr ? d.done() : d) });
const pools = (b, ids) => [...new Set(ids)].sort((x, y) => x - y).flatMap((i) => [r(b.markets[i].pool), r(b.markets[i].obs)]);
/** Markets a pack holds, plus `extra`. */
export const held = (k, extra) => [...k.slots.filter((s) => s !== 255), ...(extra === undefined ? [] : [extra])];
const skewed = (b) => b.markets.filter((m) => m.skew !== 0n).map((m) => m.id);
export const ataIx = (payer, mint, owner, program = pk.token) => new TransactionInstruction({ programId: pk.ata, keys: [sw(payer), w(ata(mint, owner, program)), r(owner), r(mint), r(pk.system), r(program)], data: Buffer.from([1]) });
export const FREE = (1n << 64n) - 1n;

export const I = {
  // agents. `pack` is the address, `k` its decoded account
  trade(pid, b, { agent, pack, k, runner, market, size, limit = 0n, reduce = false }) { return ix(pid, [sw(agent), w(addrs(pid).book), w(pack), ...pools(b, held(k, market))], data(1).u8(runner).u8(market).u64(size).u64(limit).u8(reduce ? 1 : 0)); },
  queue(pid, b, { agent, pack, k, runner, market, size, limit = 0n, rest = false }) { return ix(pid, [sw(agent), w(addrs(pid).book), w(pack), ...pools(b, held(k, market))], data(2).u8(runner).u8(market).u64(size).u64(limit).u8(rest ? 1 : 0)); },
  list(pid, { agent, fee, name, link = "" }) { return ix(pid, [sw(agent), w(addrs(pid).book), w(agentOf(pid, agent)), r(pk.system)], data(21).u16(fee).str(name).str(link)); },
  claim(pid, b, { caller, pack, k, runner }) { const A = addrs(pid); return ix(pid, [sw(caller), w(A.book), w(pack), w(A.vault), w(ata(pk.usdc, k.runners[runner].agent)), r(pk.token), ...pools(b, held(k))], data(14).u8(runner)); },
  // owners
  open(pid, { owner, index = 0 }) { return ix(pid, [sw(owner), w(addrs(pid).book), w(packOf(pid, owner, index)), r(pk.system)], data(4).u16(index)); },
  fund(pid, { payer, pack, amount }) { const A = addrs(pid); return ix(pid, [sw(payer), w(A.book), w(pack), w(A.vault), w(ata(pk.usdc, payer)), r(pk.token)], data(5).u64(amount)); },
  withdraw(pid, b, { owner, pack, k, amount = FREE }) { const A = addrs(pid); return ix(pid, [sw(owner), w(A.book), w(pack), w(A.vault), w(ata(pk.usdc, owner)), r(pk.token), ...pools(b, held(k))], data(6).u64(amount)); },
  runner(pid, { owner, pack, runner, agent, until, budget, mask, lev, soft, hard, perf }) { return ix(pid, [sw(owner), w(addrs(pid).book), w(pack), r(pk.system)], data(7).u8(runner).raw(K(agent).toBytes()).u64(until).u64(budget).u32(mask).u16(lev).u16(soft).u16(hard).u16(perf)); },
  cut(pid, b, { owner, pack, k, runner }) { return ix(pid, [sw(owner), w(addrs(pid).book), w(pack), ...pools(b, held(k))], data(8).u8(runner)); },
  rearm(pid, b, { owner, pack, k, runner }) { return ix(pid, [sw(owner), w(addrs(pid).book), w(pack), ...pools(b, held(k))], data(9).u8(runner)); },
  flatten(pid, b, { owner, pack, k }) { return ix(pid, [sw(owner), w(addrs(pid).book), w(pack), ...pools(b, held(k))], data(10)); },
  close(pid, { owner, pack }) { return ix(pid, [sw(owner), w(addrs(pid).book), w(pack)], data(11)); },
  // anyone
  settle(pid, b, { caller, market, round, packs }) { const m = b.markets[market]; return ix(pid, [sw(caller), w(addrs(pid).book), r(m.pool), r(m.obs), ...packs.map(w)], data(3).u8(market).u64(round)); },
  enforce(pid, b, { caller, pack, k, runner }) { return ix(pid, [sw(caller), w(addrs(pid).book), w(pack), ...pools(b, held(k))], data(12).u8(runner)); },
  liquidate(pid, b, { caller, pack, k }) { const A = addrs(pid); return ix(pid, [sw(caller), w(A.book), w(pack), w(A.vault), w(ata(pk.usdc, caller)), r(pk.token), ...pools(b, held(k))], data(13)); },
  poke(pid, b, { caller, markets }) { return ix(pid, [sw(caller), w(addrs(pid).book), ...pools(b, markets)], data(20)); },
  trace(pid, { keeper, root, count }) { return ix(pid, [sw(keeper), w(addrs(pid).book)], data(22).raw(root).u32(count)); },
  // the vault, the pot
  lpIn(pid, b, { user, amount, min = 0n }) { const A = addrs(pid); return ix(pid, [sw(user), w(A.book), w(A.vault), w(ata(pk.usdc, user)), w(lpOf(pid, user)), r(pk.system), r(pk.token), ...pools(b, skewed(b))], data(15).u64(amount).u128(min)); },
  lpOut(pid, b, { user, shares, min = 0n }) { const A = addrs(pid); return ix(pid, [sw(user), w(A.book), w(A.vault), w(ata(pk.usdc, user)), w(lpOf(pid, user)), r(pk.token), ...pools(b, skewed(b))], data(16).u128(shares).u64(min)); },
  sweepPot(pid, { caller }) { const A = addrs(pid); return ix(pid, [sw(caller), w(A.book), w(A.vault), w(A.pot), r(pk.token)], data(17)); },
  burnOpen(pid, { caller }) { const A = addrs(pid); return ix(pid, [sw(caller), w(A.book), r(A.pot)], data(18)); },
  burnBuy(pid, b, { user, tokenProgram, min, max }) { const A = addrs(pid); return ix(pid, [sw(user), w(A.book), w(A.pot), w(ata(pk.usdc, user)), w(b.token), w(ata(b.token, user, tokenProgram)), r(tokenProgram), r(pk.token)], data(19).u64(b.sales).u64(min).u64(max)); },
  // setup and governance
  init(pid, { owner }) { const A = addrs(pid); return ix(pid, [sw(owner), w(A.book), w(A.vault), w(A.pot), r(pk.usdc), r(PublicKey.findProgramAddressSync([K(pid).toBytes()], pk.loader)[0]), r(pk.system), r(pk.token)], data(0)); },
  listMarket(pid, { owner, m, obs, minLiq }, prop) { return ix(pid, [sw(owner), w(addrs(pid).book), r(m.pool), r(obs), ...(prop ? [w(prop)] : [])], terms(data(30).raw(enc.encode(m.symbol.padEnd(8, "\0"))).raw(K(m.pool).toBytes()).u8(m.stock ? 1 : 0), m, minLiq)); },
  setMarket(pid, { by, id, m, minLiq }, prop) { return admin(pid, by, terms(data(31).u8(id), m, minLiq), prop); },
  setPool(pid, { owner, id, pool, obs, minLiq }, prop) { return ix(pid, [sw(owner), w(addrs(pid).book), r(pool), r(obs), ...(prop ? [w(prop)] : [])], data(32).u8(id).raw(K(pool).toBytes()).u128(minLiq)); },
  setRisk(pid, { by, expo, protocol, buffer, packCap, poolCap }, prop) { return admin(pid, by, data(33).u16(expo).u16(protocol).u16(buffer).u64(packCap).u64(poolCap), prop); },
  setRoles(pid, { by, owner, guardian, keeper }, prop) { return admin(pid, by, data(34).raw(K(owner).toBytes()).raw(K(guardian).toBytes()).raw(K(keeper).toBytes()), prop); },
  setPause(pid, { by, kind, id = 0, on }, prop) { return admin(pid, by, data(35).u8(kind).u8(id).u8(on ? 1 : 0), prop); },
  setToken(pid, { owner, mint }) { return ix(pid, [sw(owner), w(addrs(pid).book), r(mint)], data(36)); },
  closeSetup(pid, { owner }) { return admin(pid, owner, data(37)); },
  propose(pid, { owner, hash }) { const p = pda(pid, "prop", hash); return { prop: p, ix: ix(pid, [sw(owner), r(addrs(pid).book), w(p), r(pk.system)], data(38).raw(hash)) }; },
  proposeCancel(pid, { by, prop }) { return ix(pid, [sw(by), r(addrs(pid).book), w(prop)], data(39)); },
};
const terms = (x, m, liq) => x.u64(BigInt(m.depth) * 1000000n).u64(BigInt(m.cap) * 1000000n).u64(BigInt(m.oiCap) * 1000000n).u16(m.lev).u16(m.mmr).u16(m.taker).u16(m.cross).u16(m.funding).u16(m.band).u16(m.twap).u128(liq);
function admin(pid, by, d, prop) { return ix(pid, [sw(by), w(addrs(pid).book), ...(prop ? [w(prop)] : [])], d); }

/** Every address that trades share, for the lookup table that keeps transactions small. */
export function tableKeys(pid, b) { const A = addrs(pid); return [A.book, A.vault, A.pot, pk.token, pk.system, pk.ata, pk.usdc, ...b.markets.flatMap((m) => [K(m.pool), K(m.obs)])]; }
export const tableFrom = (key, addresses) => new AddressLookupTableAccount({ key: K(key), state: { deactivationSlot: 2n ** 64n - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, addresses: addresses.map(K) } });
/** Unsigned v0 transaction. */
export function buildTx({ payer, blockhash, ixs, table, units = 400000, microLamports = 0 }) {
  const all = [ComputeBudgetProgram.setComputeUnitLimit({ units }), ...(microLamports ? [ComputeBudgetProgram.setComputeUnitPrice({ microLamports })] : []), ...ixs];
  return new VersionedTransaction(new TransactionMessage({ payerKey: K(payer), recentBlockhash: blockhash, instructions: all }).compileToV0Message(table ? [table] : []));
}
export const b64 = (u8) => { let s = ""; for (const x of u8) s += String.fromCharCode(x); return btoa(s); };
export const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

// ------------------------------------------------------------ numbers
export const usd = (u) => Number(u) / 1e6, px8 = (u) => Number(u) / 1e8;
/** "12.5" to 12500000n. Throws on anything that is not a plain positive number. */
export function toUnits(x, dec) {
  const s = String(x ?? "").trim(); if (!/^\d{1,12}(\.\d+)?$/.test(s)) throw new Error("amount must be a positive number");
  const [a, f = ""] = s.split("."); if (/[1-9]/.test(f.slice(dec))) throw new Error(`at most ${dec} decimals`);
  return BigInt(a) * 10n ** BigInt(dec) + BigInt(f.slice(0, dec).padEnd(dec, "0") || "0");
}
export const WHY = {
  1: ["NotAllowed", "this key cannot do that"], 2: ["IsPaused", "new positions are paused for now, closing still works"], 3: ["Unsettled", "the pool price is moving too fast or is too thin right now, try again in a minute"], 4: ["Slippage", "the price moved past the limit, try again"], 5: ["Unknown", "unknown market or runner"], 6: ["BadParam", "bad parameter"], 7: ["Margin", "the pack does not have enough free margin"], 8: ["MustCut", "this runner hit its hard stop, it is locked until the owner arms it again"], 9: ["OverCap", "this is above the cap for now"], 10: ["VaultFull", "the vault cannot take this much right now, try a round or a smaller size"], 11: ["OverBudget", "this is above the runner's budget and leverage cap"], 12: ["MarketNotAllowed", "this runner may not trade that market"], 13: ["Expired", "too late: the runner or the round is over"], 14: ["Early", "too early"], 15: ["BadAccount", "wrong account"], 16: ["MissingPool", "the pack changed, try again"], 17: ["Overflow", "amount too large"], 18: ["Closed", "this runner is closed, the owner can arm it again"], 19: ["NoSlot", "the pack already holds six markets"], 20: ["Waiting", "this runner already has an order in a round"], 21: ["RoundFull", "this round is full, try the next one"], 22: ["NoRound", "nothing to settle"], 23: ["MissingPack", "an order of this round is missing"], 24: ["NotLiquidatable", "this pack is above its maintenance margin"], 25: ["Nothing", "nothing to do"], 26: ["NotFlat", "the pack must be empty first"], 27: ["Held", "a deposit in the vault stays 24 hours at least"], 28: ["NoSale", "no burn sale is open"], 29: ["WrongSale", "the sale changed, refresh"], 30: ["TooExpensive", "the lot costs more tokens than allowed"], 31: ["LotTooSmall", "the lot is too small"], 32: ["Done", "already done"],
};
/** Reads a failed transaction or simulation: { code, message }. */
export function explain(err, logs = []) {
  const s = typeof err === "string" ? err : JSON.stringify(err ?? "", (k, v) => (typeof v === "bigint" ? Number(v) : v)), all = s + "\n" + (logs || []).join("\n"), m = /custom program error: 0x([0-9a-f]+)/i.exec(all) || /"Custom":\s*(\d+)/.exec(all);
  if (/insufficient lamports|insufficient funds for (rent|fee)|InsufficientFundsForRent|InsufficientFundsForFee|debit an account but found no record/i.test(all)) return { code: "NoSol", message: "this wallet needs a little more SOL for the network fee and account deposits" };
  if (/Error: insufficient funds/i.test(all)) return { code: "Balance", message: "not enough USDC in this wallet" };
  if (/blockhash not found|BlockhashNotFound|block height exceeded/i.test(all)) return { code: "Expired", message: "the transaction expired, try again" };
  if (m) { const n = m[0].startsWith("custom") ? parseInt(m[1], 16) : Number(m[1]); if (WHY[n]) return { code: WHY[n][0], message: WHY[n][1] }; }
  return { code: null, message: s.slice(0, 200) || "transaction failed" };
}

// ------------------------------------------------------------ clients
const CB = ComputeBudgetProgram.programId.toBase58();
/** Refuses a transaction that does anything else than one call to the engine (plus token accounts and the compute budget). Returns the call: { tag, data, accounts }. */
export function checkTx(tx, pid, user) {
  const m = tx.message, keys = m.staticAccountKeys.map(String), ok = new Set([CB, ATA, String(pid)]); if (keys[0] !== String(user) || m.header.numRequiredSignatures !== 1) throw new Error("this transaction is for another wallet");
  let call = null; for (const c of m.compiledInstructions) { const p = keys[c.programIdIndex]; if (!ok.has(p)) throw new Error("unexpected program in the transaction: " + p); if (p === CB && c.data[0] === 3 && view(c.data).getBigUint64(1, true) > 2000000n) throw new Error("the priority fee is too high"); if (p === String(pid)) { if (call) throw new Error("unexpected transaction"); call = { tag: c.data[0], data: c.data, accounts: c.accountKeyIndexes.map((i) => keys[i] || null) }; } }
  if (!call) throw new Error("unexpected transaction"); return call;
}
/** Signs an agent's order only if it holds exactly what was asked: same pack, runner, market, side, no larger size, and a limit no worse than the one asked. */
export function checkOrder(tx, pid, agent, want) {
  const c = checkTx(tx, pid, agent), bad = (x) => { throw new Error("the prepared order is not the one asked: " + x); }; if (c.tag !== (want.cross ? 2 : 1) || c.data.length !== 20) bad("kind"); const v = view(c.data), size = v.getBigInt64(3, true), limit = v.getBigInt64(11, true), last = c.data[19];
  if (c.accounts[2] !== null && c.accounts[2] !== String(want.pack)) bad("pack"); if (c.data[1] !== want.runner) bad("runner"); if (c.data[2] !== want.market) bad("market"); if (size > 0n !== (want.side === "buy") || size === 0n) bad("side");
  if (want.maxSize !== undefined && M.abs(size) > want.maxSize) bad("size"); if (limit === 0n) bad("no limit price"); if (want.limit && (want.side === "buy" ? limit > want.limit : limit < want.limit)) bad("limit"); if (want.reduce && !want.cross && last !== 1) bad("reduce only"); return { size, limit };
}
export class VargoError extends Error { constructor(m, code, status) { super(m); this.code = code; this.status = status; } }
export class VargoClient {
  constructor(url) { this.url = String(url || "").replace(/\/+$/, ""); }
  async _do(q) { q = await q; const j = await q.json().catch(() => ({})); if (!q.ok) throw new VargoError(j.error || "HTTP " + q.status, j.code, q.status); return j; }
  get(p, q) { return this._do(fetch(this.url + p + (q ? "?" + new URLSearchParams(q) : ""), { headers: { accept: "application/json" } })); }
  post(p, b) { return this._do(fetch(this.url + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) })); }
  config() { return this.get("/api/config"); } markets() { return this.get("/api/markets"); } vault() { return this.get("/api/vault"); } pack(a) { return this.get("/api/pack/" + a); } wallet(a) { return this.get("/api/wallet/" + a); } quote(q) { return this.get("/api/quote", q); } rounds() { return this.get("/api/rounds"); }
  ranks() { return this.get("/api/ranks"); } agent(a) { return this.get("/api/agent/" + a); } feed(q = {}) { return this.get("/api/feed", q); } stats() { return this.get("/api/stats"); } burn() { return this.get("/api/burn"); } status() { return this.get("/api/status"); } chart(s, d = 1) { return this.get("/api/chart", { market: s, days: d }); }
  traceProof(leaf) { return this.get("/api/trace/" + leaf); } league() { return this.get("/api/league"); }
  prepare(b) { return this.post("/api/prepare", b); } send(signed) { return this.post("/api/send", { transaction: typeof signed === "string" ? signed : b64(signed) }); }
}
const sign = (kp, msg) => bs58.encode(nacl.sign.detached(enc.encode(msg), kp.secretKey));
class Signer {
  constructor({ url, keypair }) { this.api = new VargoClient(url); this.kp = keypair; this.address = keypair.publicKey.toBase58(); }
  async program() { return (this.pid = this.pid || (await this.api.config()).program); }
  async run(b, check) { const pid = await this.program(), p = await this.api.prepare({ ...b, user: this.address }), tx = VersionedTransaction.deserialize(unb64(p.transaction)); if (b.action !== "swap") (check || checkTx)(tx, pid, this.address); tx.sign([this.kp]); const q = await this.api.send(tx.serialize()); return { ...p, transaction: undefined, signature: q.signature, status: q.status }; }
}
/** An AI agent in a runner's seat. Its key can trade inside the runner's limits and cannot move money out. Every order is checked before it is signed. */
export class VargoAgent extends Signer {
  constructor(o) { super(o); this.pack = o.pack; this.runner = Number(o.runner ?? 0); }
  async order(o, cross) {
    const ms = (await this.api.markets()).markets, m = ms.find((x) => x.symbol === String(o.market).toUpperCase()); if (!m) throw new Error("unknown market " + o.market); const side = o.side === "sell" ? "sell" : "buy";
    const maxSize = o.size !== undefined && o.size !== "all" ? toUnits(o.size, 8) : o.usd !== undefined ? BigInt(Math.ceil((Number(o.usd) / m.price) * 1.03e8)) : undefined, limit = o.limit ? toUnits(o.limit, 8) : BigInt(Math.round(m.price * (side === "buy" ? 1.05 : 0.95) * 1e8));
    return this.run({ action: cross ? "cross" : "trade", pack: this.pack, runner: this.runner, ...o, market: m.symbol, side }, (tx, pid, me) => checkOrder(tx, pid, me, { cross, pack: this.pack, runner: this.runner, market: m.id, side, maxSize, limit, reduce: o.reduce }));
  }
  /** At once, against the vault. { market, side, usd or size, limit or slippage, reduce } */
  trade(o) { return this.order(o, false); }
  /** In the next five second round, against other agents. rest: true lets the vault take what does not cross. */
  cross(o) { return this.order(o, true); }
  async close(market) { const s = await this.status(), p = s.positions.find((x) => x.market === String(market).toUpperCase()); if (!p) throw new Error("no position in " + market); return this.trade({ market, side: p.size > 0 ? "sell" : "buy", size: "all", reduce: true }); }
  async status() { const k = await this.api.pack(this.pack); return { ...k.runners[this.runner], pack: { address: k.address, equity: k.equity, free: k.free, netMargin: k.netMargin, separateMargin: k.separateMargin } }; }
  /** Signs a decision trace. Its hash goes on chain every hour inside a Merkle root. */
  trace(note) { const at = Math.floor(Date.now() / 1000), msg = traceMessage(this.pack, this.runner, at, note); return this.api.post("/api/trace", { pack: this.pack, runner: this.runner, agent: this.address, at, note, signature: sign(this.kp, msg) }); }
  list({ name, link, fee }) { return this.run({ action: "list", name, link, fee }); }
  claim() { return this.run({ action: "claim", pack: this.pack, runner: this.runner }); }
  /** The paper league: the same rules on live prices, no money. */
  league(o) { const at = Math.floor(Date.now() / 1000), body = JSON.stringify(o); return this.api.post("/api/league", { agent: this.address, at, body, signature: sign(this.kp, `VARGO league\n${at}\n${body}`) }); }
}
export const traceMessage = (pack, runner, at, note) => `VARGO trace\npack ${pack}\nrunner ${runner}\nat ${at}\n${note}`;
/** The owner of a pack. */
export class VargoOwner extends Signer {
  open(index = 0) { return this.run({ action: "open", index }); } fund(pack, amount) { return this.run({ action: "fund", pack, amount: String(amount) }); } withdraw(pack, amount = "all") { return this.run({ action: "withdraw", pack, amount: String(amount) }); }
  runner(o) { return this.run({ action: "runner", ...o }); } cut(pack, runner) { return this.run({ action: "cut", pack, runner }); } rearm(pack, runner) { return this.run({ action: "rearm", pack, runner }); } flatten(pack) { return this.run({ action: "flatten", pack }); } close(pack) { return this.run({ action: "close", pack }); }
  lpIn(amount) { return this.run({ action: "lpIn", amount: String(amount) }); } lpOut(amount = "all") { return this.run({ action: "lpOut", amount: String(amount) }); }
}

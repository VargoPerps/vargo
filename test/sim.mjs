// A local Solana chain (LiteSVM) with fake pools at the real addresses, and a JSON-RPC server on top of it for the Worker and the scripts.
import { createRequire } from "node:module"; import http from "node:http"; import bs58 from "bs58";
import { PublicKey, Keypair, VersionedTransaction, TransactionMessage, AddressLookupTableAccount, SystemProgram } from "@solana/web3.js";
import * as S from "../shared/sdk.js";
const require = createRequire(import.meta.url), N = require("litesvm/dist/internal.js");
const CLOCK = new PublicKey("SysvarC1ock11111111111111111111111111111111");
export const M = S.M, U = 1000000n, T = 1000000000n;

export class Sim {
  constructor() {
    const v = (this.v = new N.LiteSvm()); v.setFeatureSet(N.FeatureSet.allEnabled());
    v.setBuiltins(); v.setLamports(10n ** 18n); v.setSysvars(); v.setPrecompiles(); v.setDefaultPrograms(); v.setSigverify(true); v.setBlockhashCheck(true); v.setTransactionHistory(100000n); v.setLogBytesLimit(null);
    this.now = Math.floor(Date.now() / 1000); this.slot = 1000n; this.clock(); this.sigs = []; this.txs = new Map(); this.pools = {};
    this.mintAuth = Keypair.generate(); this.setMint(S.pk.usdc, S.pk.token, 6);
  }
  clock() { const c = this.v.getClock(); c.unixTimestamp = BigInt(this.now); c.slot = this.slot; this.v.setClock(c); try { this.v.setSlotHashes([0n, 1n, 2n, 3n].map((k) => { const h = new N.SlotHash(); h.slot = this.slot - k; h.hash = String(SystemProgram.programId); return h; })); } catch { const l = this.v.getSlotHashes(); if (l.length) { l[0].slot = this.slot; this.v.setSlotHashes(l); } } }
  tick(s = 1, slots = 1, keep) { this.now += s; this.slot += BigInt(Math.max(1, slots)); this.v.warpToSlot(this.slot); this.clock(); if (!keep) this.v.expireBlockhash(); }
  set(k, data, owner, lamports) { this.v.setAccount(new PublicKey(k).toBytes(), new N.Account(lamports ?? this.v.minimumBalanceForRentExemption(BigInt(data.length)), data, new PublicKey(owner).toBytes(), false, 0n)); }
  get(k) { const a = this.v.getAccount(new PublicKey(k).toBytes()); if (!a) return null; const f = (x) => (typeof a[x] === "function" ? a[x]() : a[x]); return { data: Uint8Array.from(f("data")), owner: new PublicKey(f("owner")), lamports: f("lamports"), executable: f("executable") }; }
  setMint(k, program, dec, supply = 0n, extra = []) { const d = Buffer.alloc(82); d.writeUInt32LE(1, 0); this.mintAuth.publicKey.toBuffer().copy(d, 4); d.writeBigUInt64LE(supply, 36); d[44] = dec; d[45] = 1; this.set(k, Uint8Array.from([...d, ...extra]), program); }
  setToken(mint, owner, amount, program = S.pk.token) { const d = Buffer.alloc(165); new PublicKey(mint).toBuffer().copy(d, 0); new PublicKey(owner).toBuffer().copy(d, 32); d.writeBigUInt64LE(amount, 64); d[108] = 1; const k = S.ata(mint, owner, program); this.set(k, Uint8Array.from(d), program); return k; }
  bal(mint, owner, program = S.pk.token) { const a = this.get(S.ata(mint, owner, program)); return a && a.data.length >= 72 ? S.tokenAmount(a.data) : 0n; }

  // ------------------------------------------------------------ pools
  /** price in USDC. The history starts flat, one observation every 20 seconds for 40 minutes. */
  addPool(m, price, { invert = false, dec = m.symbol === "SOL" ? 9 : 8 } = {}) {
    const mint = m.mint ? new PublicKey(m.mint) : m.symbol === "SOL" ? new PublicKey("So11111111111111111111111111111111111111112") : Keypair.fromSeed(Buffer.from(m.symbol.padEnd(32, "x"))).publicKey, obs = Keypair.fromSeed(Buffer.from(("obs" + m.symbol).padEnd(32, "o"))).publicKey;
    if (m.symbol !== "SOL") this.setMint(mint, S.pk.token, dec);
    const p = (this.pools[m.pool] = { m, mint, obs, dec, invert, liq: 10n ** 12n, list: [], i: 0 }); p.tick = this.tickOf(p, price); p.sqrt = this.sqrtOf(p, price);
    let cum = 5000n; for (let k = 0; k < 100; k++) { p.list.push([this.now - (100 - k) * 20, cum]); cum += BigInt(p.tick) * 20n; } p.i = 99; this.write(m.pool); return p;
  }
  raw(p, price) { const r = price * 10 ** (6 - p.dec); return p.invert ? 1 / r : r; }
  tickOf(p, price) { return Math.floor(Math.log(this.raw(p, price)) / Math.log(1.0001)); }
  sqrtOf(p, price) { return BigInt(Math.floor(Math.sqrt(this.raw(p, price)) * 2 ** 64)); }
  /** A swap that moves the price, recorded the way the pool program does. */
  move(pool, price) {
    const p = this.pools[pool], t = this.tickOf(p, price);
    if (t !== p.tick) { const [ts, cum] = p.list[p.i]; if (this.now - ts >= 15) { p.i = (p.i + 1) % 100; p.list[p.i] = [this.now, cum + BigInt(p.tick) * BigInt(this.now - ts)]; } }
    p.tick = t; p.sqrt = this.sqrtOf(p, price); this.write(pool);
  }
  write(pool) {
    const p = this.pools[pool], d = Buffer.alloc(1544), o = Buffer.alloc(4483), u = S.pk.usdc.toBuffer(), [m0, m1, d0, d1] = p.invert ? [u, p.mint.toBuffer(), 6, p.dec] : [p.mint.toBuffer(), u, p.dec, 6];
    m0.copy(d, 73); m1.copy(d, 105); p.obs.toBuffer().copy(d, 201); d[233] = d0; d[234] = d1; d.writeUInt16LE(1, 235); w128(d, 237, p.liq); w128(d, 253, p.sqrt); d.writeInt32LE(p.tick, 269);
    o[8] = 1; o.writeUInt16LE(p.i, 17); new PublicKey(pool).toBuffer().copy(o, 19); p.list.forEach(([t, c], k) => { o.writeUInt32LE(t, 51 + 44 * k); o.writeBigInt64LE(c, 55 + 44 * k); });
    this.set(pool, Uint8Array.from(d), S.pk.clmm); this.set(p.obs, Uint8Array.from(o), S.pk.clmm);
  }
  px(m) { return S.readPrice(m, this.get(m.pool).data, this.get(m.obs).data, this.now); }
  prices(b) { return Object.fromEntries(b.markets.map((m) => [m.id, this.px(m)])); }

  // ------------------------------------------------------------ transactions
  wallet(sol = 10, usdc = 0) { const k = Keypair.generate(); this.v.airdrop(k.publicKey.toBytes(), BigInt(Math.round(sol * 1e9))); if (usdc !== null) this.setToken(S.pk.usdc, k.publicKey, BigInt(Math.round(usdc * 1e6))); return k; }
  submit(bytes) {
    const tx = VersionedTransaction.deserialize(bytes), sig = bs58.encode(tx.signatures[0]), r = this.v.sendVersionedTransaction(bytes), bad = r instanceof N.FailedTransactionMetadata, meta = bad ? r.meta() : r, err = bad ? errOf(r) : null;
    const lut = tx.message.addressTableLookups?.flatMap((l) => { const a = this.get(l.accountKey); if (!a) return []; const list = AddressLookupTableAccount.deserialize(a.data).addresses; return [...l.writableIndexes, ...l.readonlyIndexes].map((i) => list[i]); }) || [];
    const rec = { sig, slot: Number(this.slot), time: this.now, err, logs: meta.logs(), cu: Number(meta.computeUnitsConsumed()), keys: [...tx.message.staticAccountKeys, ...lut].map(String), size: bytes.length };
    if (!bad || rec.cu > 0) { this.sigs.unshift(rec); this.txs.set(sig, rec); } return rec;
  }
  /** Signs and sends. Throws { code } like the SDK would report. */
  send(ixs, signers, { table, units = 1400000 } = {}) {
    const list = Array.isArray(ixs) ? ixs : [ixs], tx = S.buildTx({ payer: signers[0].publicKey, blockhash: this.v.latestBlockhash(), ixs: list, table, units }); tx.sign(signers);
    const r = this.submit(tx.serialize()); this.v.expireBlockhash(); if (r.err) { const e = S.explain(r.err, r.logs); throw Object.assign(new Error(e.code + ": " + e.message + "\n" + r.logs.slice(-6).join("\n")), { code: e.code, logs: r.logs }); } return r;
  }

  // ------------------------------------------------------------ JSON-RPC
  rpc(method, p = []) {
    const ctx = (value) => ({ context: { slot: Number(this.slot), apiVersion: "4.5.0" }, value }), acc = (k) => { const a = this.get(k); return a && (a.lamports > 0n || a.data.length) ? { data: [Buffer.from(a.data).toString("base64"), "base64"], owner: String(a.owner), lamports: Number(a.lamports), executable: !!a.executable, rentEpoch: 0, space: a.data.length } : null; };
    switch (method) {
      case "getHealth": return "ok"; case "getVersion": return { "solana-core": "4.5.0" }; case "getSlot": case "getBlockHeight": return Number(this.slot);
      case "getLatestBlockhash": return ctx({ blockhash: this.v.latestBlockhash(), lastValidBlockHeight: Number(this.slot) + 150 });
      case "getBalance": return ctx(Number(this.v.getBalance(new PublicKey(p[0]).toBytes()) || 0n));
      case "getMinimumBalanceForRentExemption": return Number(this.v.minimumBalanceForRentExemption(BigInt(p[0])));
      case "getAccountInfo": return ctx(acc(p[0])); case "getMultipleAccounts": return ctx(p[0].map(acc));
      case "getRecentPrioritizationFees": return [];
      case "getProgramAccounts": return this.v.getProgramAccounts(new PublicKey(p[0]).toBytes()).map((x) => { const f = (o, k) => (typeof o[k] === "function" ? o[k]() : o[k]), k = String(new PublicKey(f(x, "address"))); return { pubkey: k, account: acc(k) }; }).filter((x) => x.account && (p[1]?.filters || []).every((f) => { const d = Buffer.from(x.account.data[0], "base64"); return f.dataSize ? d.length === f.dataSize : d.subarray(f.memcmp.offset).subarray(0, bs58.decode(f.memcmp.bytes).length).equals(Buffer.from(bs58.decode(f.memcmp.bytes))); }));
      case "sendTransaction": { const r = this.submit(Buffer.from(p[0], "base64")); if (r.err && !r.cu) throw Object.assign(new Error("Transaction simulation failed: " + JSON.stringify(r.err)), { data: { err: r.err, logs: r.logs } }); if (!this.real) this.tick(1, 1, true); return r.sig; }
      case "simulateTransaction": { const b = Buffer.from(p[0], "base64"); this.v.setSigverify(false); const r = this.v.simulateVersionedTransaction(b); this.v.setSigverify(true); const bad = r instanceof N.FailedTransactionMetadata, m = r.meta(); return ctx({ err: bad ? errOf(r) : null, logs: m.logs(), unitsConsumed: Number(m.computeUnitsConsumed()), accounts: null }); }
      case "getSignatureStatuses": return ctx(p[0].map((s) => { const r = this.txs.get(s); return r ? { slot: r.slot, confirmations: null, err: r.err, confirmationStatus: "finalized", status: r.err ? { Err: r.err } : { Ok: null } } : null; }));
      case "getSignaturesForAddress": { let l = this.sigs.filter((x) => x.keys.includes(p[0])); const o = p[1] || {}; if (o.before) l = l.slice(l.findIndex((x) => x.sig === o.before) + 1); if (o.until) { const i = l.findIndex((x) => x.sig === o.until); if (i >= 0) l = l.slice(0, i); } return l.slice(0, o.limit || 1000).map((x) => ({ signature: x.sig, slot: x.slot, err: x.err, blockTime: x.time, memo: null, confirmationStatus: "finalized" })); }
      case "getTransaction": { const r = this.txs.get(p[0]); return r ? { slot: r.slot, blockTime: r.time, meta: { err: r.err, logMessages: r.logs, fee: 5000 }, transaction: null } : null; }
      case "getTokenAccountsByOwner": return ctx(this.v.getProgramAccounts(new PublicKey(p[1].programId).toBytes()).map((x) => { const f = (o, k) => (typeof o[k] === "function" ? o[k]() : o[k]), k = String(new PublicKey(f(x, "address"))); return { pubkey: k, account: acc(k) }; }).filter((x) => x.account && x.account.space >= 165 && String(new PublicKey(Buffer.from(x.account.data[0], "base64").subarray(32, 64))) === p[0]));
      default: throw Object.assign(new Error("method not found: " + method), { code: -32601 });
    }
  }
  serve(port) {
    const one = (q) => { try { return { jsonrpc: "2.0", id: q.id, result: this.rpc(q.method, q.params) }; } catch (e) { return { jsonrpc: "2.0", id: q.id, error: { code: e.code || -32002, message: e.message, data: e.data } }; } };
    return new Promise((ok) => { const s = http.createServer((q, r) => { let b = ""; q.on("data", (d) => (b += d)); q.on("end", () => { if (q.url === "/tick") { this.tick(Number(b) || 1); r.end("{}"); return; } if (q.url === "/move") { const x = JSON.parse(b); this.move(x.pool, x.price); r.end("{}"); return; } const j = JSON.parse(b); r.setHeader("content-type", "application/json"); r.end(JSON.stringify(Array.isArray(j) ? j.map(one) : one(j), (k, v) => (typeof v === "bigint" ? Number(v) : v))); }); }).listen(port, "127.0.0.1", () => ok(s)); });
  }
}
function w128(d, o, x) { d.writeBigUInt64LE(x & (2n ** 64n - 1n), o); d.writeBigUInt64LE(x >> 64n, o + 8); }
function errOf(r) { const e = r.err(); if (e === null || typeof e !== "object") return String(e); const f = (o, k) => (typeof o[k] === "function" ? o[k]() : o[k]); try { const i = f(e, "index"), x = f(e, "err"); const c = x && typeof x === "object" ? f(x, "code") : undefined; if (i !== undefined) return { InstructionError: [i, c !== undefined ? { Custom: Number(c) } : String(x)] }; } catch {} return String(r.toString?.() ?? e); }
export { Keypair, PublicKey, SystemProgram, CLOCK };

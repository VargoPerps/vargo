// Deployment steps shared by launch.mjs (mainnet) and the tests. Each step is saved: a run that stops resumes where it was.
import { Keypair, PublicKey, SystemProgram, TransactionInstruction, AddressLookupTableProgram } from "@solana/web3.js";
import * as S from "../shared/sdk.js";
const RENT = new PublicKey("SysvarRent111111111111111111111111111111111"), CLK = new PublicKey("SysvarC1ock11111111111111111111111111111111");
const L = (keys, d) => new TransactionInstruction({ programId: S.pk.loader, keys, data: d }), m = (pubkey, isWritable, isSigner = false) => ({ pubkey, isWritable, isSigner });
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; }, u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const CHUNK = 900, sleep = (x) => new Promise((r) => setTimeout(r, x));

/** SOL needed for everything, from the rent in force today. */
export async function cost(c, size, markets = S.MARKETS.length) {
  const r = (n) => c.rent(n), [prog, data, book, tk, alt] = await Promise.all([r(36), r(45 + size), r(400 + 344 * 12), r(165), r(56 + 32 * (7 + 2 * markets))]);
  return { program: prog + data, rest: book + 2 * tk + alt + 6000 * (Math.ceil(size / CHUNK) + 40) };
}

/** Fire and forget through several nodes at once: no waiting on a busy one. The buffer itself says what arrived. */
const push = async (c, raw) => {
  const params = [raw, { encoding: "base64", skipPreflight: true, maxRetries: 5 }]; if (c.fn) { try { await c.call("sendTransaction", params); } catch {} return; }
  const urls = /127\.0\.0\.1|localhost/.test(c.url) ? [c.url] : [c.url, "https://api.mainnet-beta.solana.com", "https://solana-rpc.publicnode.com"];
  await Promise.allSettled(urls.map((u) => fetch(u, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "sendTransaction", params }), signal: AbortSignal.timeout(4000) })));
};

/** Puts the program on chain: writes a buffer in small parts, then deploys it (or upgrades). */
export async function deployProgram({ c, so, payer, program, st, save, log }) {
  const pid = program.publicKey, pd = PublicKey.findProgramAddressSync([pid.toBytes()], S.pk.loader)[0], cur = await c.account(pd), same = cur && Buffer.from(cur.data).subarray(45, 45 + so.length).equals(so);
  if (same) return pid;
  if (!st.buffer) { st.buffer = Buffer.from(Keypair.generate().secretKey).toString("base64"); save(); }
  const buf = Keypair.fromSecretKey(Buffer.from(st.buffer, "base64")), size = 37 + so.length;
  if (!(await c.account(buf.publicKey))) await c.send([SystemProgram.createAccount({ fromPubkey: payer.publicKey, newAccountPubkey: buf.publicKey, lamports: await c.rent(size), space: size, programId: S.pk.loader }), L([m(buf.publicKey, true), m(payer.publicKey, false)], u32(0))], [payer, buf]);
  for (let round = 0; ; round++) {
    const have = Buffer.from((await c.account(buf.publicKey)).data).subarray(37), todo = [];
    for (let o = 0; o < so.length; o += CHUNK) { const part = so.subarray(o, o + CHUNK); if (!have.subarray(o, o + part.length).equals(part)) todo.push([o, part]); }
    if (!todo.length) break; if (round > 25) throw new Error("the program could not be written, run again");
    log(`  program: ${Math.ceil(so.length / CHUNK) - todo.length}/${Math.ceil(so.length / CHUNK)} parts written`);
    let { blockhash } = await c.blockhash(), at = Date.now();
    for (let i = 0; i < todo.length; i += 4) {
      if (Date.now() - at > 20000) { ({ blockhash } = await c.blockhash()); at = Date.now(); } // a slow round must not outlive its blockhash
      await Promise.all(todo.slice(i, i + 4).map(async ([o, part]) => { const tx = S.buildTx({ payer: payer.publicKey, blockhash, ixs: [L([m(buf.publicKey, true), m(payer.publicKey, false, true)], Buffer.concat([u32(1), u32(o), u64(part.length), part]))], units: 6000, microLamports: 200000 }); tx.sign([payer]); await push(c, S.b64(tx.serialize())); }));
      if (!c.fn) await sleep(500);
    }
    if (!c.fn) await sleep(6000);
  }
  if (cur) {
    const room = cur.data.length - 45; if (room < so.length) await c.send(L([m(pd, true), m(pid, true), m(SystemProgram.programId, false), m(payer.publicKey, true, true)], Buffer.concat([u32(6), u32(so.length - room)])), [payer]);
    await c.send(L([m(pd, true), m(pid, true), m(buf.publicKey, true), m(payer.publicKey, true), m(RENT, false), m(CLK, false), m(payer.publicKey, false, true)], u32(3)), [payer]);
  } else await c.send([SystemProgram.createAccount({ fromPubkey: payer.publicKey, newAccountPubkey: pid, lamports: await c.rent(36), space: 36, programId: S.pk.loader }), L([m(payer.publicKey, true, true), m(pd, true), m(pid, true), m(buf.publicKey, true), m(RENT, false), m(CLK, false), m(SystemProgram.programId, false), m(payer.publicKey, false, true)], Buffer.concat([u32(2), u64(so.length)]))], [payer, program]);
  delete st.buffer; save(); log("Program : " + pid); return pid;
}

/** Book, markets, lookup table, keeper role. */
export async function setup({ c, pid, owner, keeper, markets, st, save, log }) {
  const A = S.addrs(pid), o = owner.publicKey, read = async () => { const a = await c.account(A.book); return a && S.decodeBook(a.data); };
  let b = await read(); if (!b) { await c.send(S.I.init(pid, { owner: o }), [owner]); b = await read(); log("Book    : " + A.book); }
  for (let i = b.markets.length; i < markets.length; i++) {
    const x = markets[i], p = await c.account(x.pool); if (!p || p.owner !== S.CLMM) throw new Error(`${x.symbol}: ${x.pool} is not a Raydium concentrated pool`);
    const v = new DataView(p.data.buffer, p.data.byteOffset), obs = new PublicKey(p.data.subarray(201, 233)), liq = v.getBigUint64(237, true) | (v.getBigUint64(245, true) << 64n);
    await c.send(S.I.listMarket(pid, { owner: o, m: x, obs, minLiq: liq / 10n }), [owner]);
  }
  b = await read(); log(`${b.markets.length} markets`);
  const want = S.tableKeys(pid, b); let t = st.table && (await c.table(st.table));
  if (!t) { const slot = await c.call("getSlot", [{ commitment: "finalized" }]), [ix, key] = AddressLookupTableProgram.createLookupTable({ authority: o, payer: o, recentSlot: slot }); await c.send(ix, [owner]); st.table = String(key); save(); t = await c.table(key); }
  const have = new Set((t ? t.state.addresses : []).map(String)), miss = want.filter((k) => !have.has(String(k)));
  for (let i = 0; i < miss.length; i += 25) await c.send(AddressLookupTableProgram.extendLookupTable({ payer: o, authority: o, lookupTable: new PublicKey(st.table), addresses: miss.slice(i, i + 25) }), [owner]);
  if (miss.length) { log("Table   : " + st.table); if (!c.fn) await sleep(2000); } // new addresses of a table work from the next slot
  if (keeper && b.keeper !== String(keeper)) { await c.send(S.I.setRoles(pid, { by: o, owner: b.owner, guardian: b.guardian, keeper }), [owner]); log("Keeper  : " + keeper); }
  return read();
}

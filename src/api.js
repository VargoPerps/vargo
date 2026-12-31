// Public API, also used by the MCP server. It holds no key of any user: it prepares a transaction, the wallet or the agent signs it.
import nacl from "tweetnacl"; import bs58 from "bs58";
import * as S from "../shared/sdk.js";
import { Chain } from "../shared/rpc.js";

const { M, usd, px8 } = S;
export const desk = (env) => env.DESK.get(env.DESK.idFromName("main"));
export const chain = (env) => new Chain(env.SOL_RPC || S.PUBLIC_RPC);
export const getConfig = (env) => env.DB.get("config", "json");
export class Bad extends Error { constructor(m, status = 400, code) { super(m); this.status = status; this.code = code; } }
const why = (code) => { const x = Object.values(S.WHY).find((y) => y[0] === code); return new Bad(x ? x[1] : code, 409, code); };
export const normAddr = (a) => { try { return new S.PublicKey(String(a)).toBase58(); } catch { return null; } };
export const addr = (a, name) => { const x = normAddr(a || ""); if (!x) throw new Bad(`${name} must be a Solana address`); return x; };
const amt = (x, dec, name) => { try { const u = S.toUnits(typeof x === "number" ? x.toFixed(dec) : x, dec); if (u === 0n) throw 0; return u; } catch { throw new Bad(`${name} must be a positive number`); } };
const int = (x, lo, hi, name) => { const n = Number(x); if (!Number.isInteger(n) || n < lo || n > hi) throw new Bad(`${name} must be a whole number from ${lo} to ${hi}`); return n; };
const part = (x, lo, hi, name) => { const n = Number(x); if (!(n >= lo && n <= hi)) throw new Bad(`${name} must be between ${lo * 100}% and ${hi * 100}%, written like ${hi / 2}`); return Math.round(n * 1e4); };
const slip = (x) => { const s = x === undefined || x === "" ? 50 : Math.round(Number(x)); if (!(s >= 0 && s <= 1000)) throw new Bad("slippage must be between 0 and 1000 basis points"); return BigInt(s); };
const unpack = (s) => { s.px = Object.fromEntries(Object.entries(s.px)); return s; };
async function snap(env, pack) { const s = await desk(env).snapshot(pack); if (!s) throw new Bad("the program is not deployed yet", 503); if (pack && !s.k) throw new Bad("no pack at this address", 404); return unpack(s); }
const market = (L, q) => { const s = String(q ?? "").toUpperCase(), m = L.b.markets.find((x) => x.symbol === s || String(x.id) === s); if (!m) throw new Bad(`market must be one of ${L.b.markets.map((x) => x.symbol).join(", ")}`, 404); return m; };
/** Signed size of an order, from a size in the asset, "all", or a value in USDC. */
function sizeOf(q, m, y, k, ri) {
  const side = q.side === "sell" ? -1n : q.side === "buy" ? 1n : null; if (!side) throw new Bad("side must be buy or sell"); if (!y) throw why("Unsettled");
  if (q.size === "all") { const i = k ? k.slots.indexOf(m.id) : -1, s = i < 0 ? 0n : k.runners[ri].pos[i].size; if (s === 0n) throw new Bad(`this runner holds no ${m.symbol}`, 409, "Nothing"); return -s; }
  if (q.size !== undefined && q.size !== "") return side * amt(q.size, 8, "size"); return (side * amt(q.usd, 6, "usd") * M.LOT) / y.mark;
}
const seat = (k, i) => { const n = int(i ?? 0, 0, 15, "runner"); if (!k.runners[n]) throw new Bad("no such runner in this pack", 404); return n; };
/** Orders of rounds that are over count for nothing, as in the program. */
const swept = (k, now) => { for (const r of k.runners) if (r.order && now > M.closeOf(r.order.round) + M.GRACE) { k.pending -= r.order.margin; r.order = null; } return k; };

/** What an order would do now: at once against the vault, or in the next round. With a pack, every check of the program runs too. */
export async function quote(env, q) {
  const L = await snap(env, q.pack ? addr(q.pack, "pack") : null), m = market(L, q.market), y = L.px[m.id], k = L.k && swept(L.k, L.now), ri = k ? seat(k, q.runner) : 0, d = sizeOf(q, m, y, k, ri), n = M.notional(d, y.mark), ro = M.room(L.b, m, L.px), price = M.vaultPrice(m, y, d), fee = M.feeOf(d, price, m.taker), cp = y.cross || y.mark, id = M.roundOf(L.now), w = (await desk(env).rounds()).waiting.find((x) => x.market === m.symbol && x.round === id);
  const out = { market: m.symbol, side: d > 0n ? "buy" : "sell", size: Math.abs(Number(d)) / 1e8, notional: usd(n), margin: usd(M.ceil(n * 100n, BigInt(m.lev))), spot: px8(y.spot), mark: px8(y.mark), settled: y.ok, vault: { price: px8(price), fee: usd(fee), room: usd(d > 0n ? ro.buy : ro.sell), cost: usd(M.abs(M.ceil(d * price, M.LOT) - M.ceil(d * y.mark, M.LOT)) + fee) }, round: { price: px8(cp), fee: usd(M.feeOf(d, cp, m.cross)), id, closes: M.closeOf(id), opposite: w ? (d > 0n ? w.sell : w.buy) : 0, room: usd(ro.cross) } };
  if (k) { const a = M.tryOrder(L.b, k, ri, m.id, d, L.px, L.now, {}), c = M.tryOrder(L.b, k, ri, m.id, d, L.px, L.now, { cross: true }), t = (x) => (x.error ? { ok: false, code: x.error, reason: why(x.error).message } : { ok: true }); out.vault = { ...out.vault, ...t(a) }; out.round = { ...out.round, ...t(c) }; } return out;
}

/** One unsigned transaction for the signer's own key, simulated first. */
export async function prepare(env, b) {
  const cfg = await getConfig(env); if (!cfg) throw new Bad("the program is not deployed yet", 503);
  const c = chain(env), pid = cfg.program, user = addr(b.user, "user"), a = b.action; let ixs = [], out = {}, units = 400000;
  const usdc = async () => { const x = await c.account(S.ata(S.USDC, user)); return x ? S.tokenAmount(x.data) : 0n; }, pack = async () => { const id = addr(b.pack, "pack"), L = await snap(env, id); swept(L.k, L.now); return { id, L, k: L.k, B: L.b }; }, mine = async () => { const x = await pack(); if (x.k.owner !== user) throw new Bad("only the owner of this pack can do that", 403, "NotAllowed"); return x; };
  const enough = async (u) => { const h = await usdc(); if (h < u) throw new Bad(`this wallet holds ${usd(h).toFixed(2)} USDC`, 400, "Balance"); };

  if (a === "trade" || a === "cross") {
    const { id, L, k, B } = await pack(), ri = seat(k, b.runner), r = k.runners[ri], m = market(L, b.market), y = L.px[m.id]; if (r.agent !== user) throw new Bad("this key has no seat there", 403, "NotAllowed");
    const d = sizeOf(b, m, y, k, ri), cross = a === "cross", q = M.tryOrder(B, k, ri, m.id, d, L.px, L.now, { cross, reduce: !!b.reduce }); if (q.error) throw why(q.error);
    const at = cross ? y.mark : q.price, limit = b.limit ? amt(b.limit, 8, "limit") : d > 0n ? (at * (M.BPS + slip(b.slippage))) / M.BPS : (at * (M.BPS - slip(b.slippage))) / M.BPS;
    ixs = [S.I[cross ? "queue" : "trade"](pid, B, { agent: user, pack: id, k, runner: ri, market: m.id, size: d, limit, reduce: !!b.reduce, rest: !!b.rest })]; const round = M.roundOf(L.now);
    out = { market: m.symbol, side: d > 0n ? "buy" : "sell", size: Math.abs(Number(d)) / 1e8, notional: usd(M.notional(d, y.mark)), limit: px8(limit), ...(cross ? { round, closes: M.closeOf(round), reserved: usd(q.margin) } : { price: px8(q.price), fee: usd(q.fee) }) };
  } else if (a === "open") {
    const i = int(b.index ?? 0, 0, 65535, "index"), id = String(S.packOf(pid, user, i)); if (S.isPack(await c.account(id), pid)) throw new Bad("this pack is already open", 409, "Done"); ixs = [S.I.open(pid, { owner: user, index: i })]; out = { pack: id, index: i };
  } else if (a === "fund") {
    const { id, k, B } = await pack(), u = amt(b.amount, 6, "amount"); if (B.paused) throw why("IsPaused"); await enough(u); if (k.cash + u > B.packCap) throw new Bad(`a pack holds ${usd(B.packCap)} USDC at most for now`, 409, "OverCap"); ixs = [S.I.fund(pid, { payer: user, pack: id, amount: u })]; out = { pack: id, usdc: usd(u) };
  } else if (a === "withdraw") {
    const { id, L, k, B } = await mine(), R = M.risk(B, k, L.px, true), free = R.eq - R.im - k.pending, u = b.amount === "all" || b.amount === undefined ? free : amt(b.amount, 6, "amount"); if (u <= 0n || u > free) throw new Bad(`${usd(free > 0n ? free : 0n).toFixed(2)} USDC can leave now, the rest is margin`, 409, "Margin"); ixs = [S.ataIx(user, S.USDC, user), S.I.withdraw(pid, B, { owner: user, pack: id, k, amount: b.amount === "all" || b.amount === undefined ? S.FREE : u })]; out = { pack: id, usdc: usd(u) };
  } else if (a === "runner") {
    const { id, L, k, B } = await mine(), i = int(b.runner ?? k.runners.length, 0, 15, "runner"), old = k.runners[i]; if (i > k.runners.length) throw new Bad(`the next free runner is ${k.runners.length}`); const o = old || {}, agent = b.agent ? addr(b.agent, "agent") : o.agent; if (!agent) throw new Bad("agent must be the Solana address of the agent's key");
    const list = b.markets === undefined ? null : (Array.isArray(b.markets) ? b.markets : String(b.markets).split(/[\s,]+/)).filter(Boolean), mask = list ? list.reduce((x, s) => x | (1 << market(L, s).id), 0) : old ? o.mask : (1 << B.markets.length) - 1, days = Number(b.days ?? 30); if (!(days > 0 && days <= 3650)) throw new Bad("days must be between 1 and 3650");
    const v = { budget: b.budget !== undefined || !old ? amt(b.budget, 6, "budget") : o.budget, lev: b.leverage !== undefined ? Math.round(Number(b.leverage) * 100) : old ? o.lev : 300, soft: b.softStop !== undefined ? part(b.softStop, 0.001, 0.98, "softStop") : old ? o.soft : 500, hard: b.hardStop !== undefined ? part(b.hardStop, 0.002, 0.99, "hardStop") : old ? o.hard : 1000, perf: b.profitShare !== undefined ? part(b.profitShare, 0, 0.3, "profitShare") : old ? o.perf : 0 }; if (!(v.lev >= 10 && v.lev <= 2000)) throw new Bad("leverage must be between 0.1 and 20"); if (v.soft >= v.hard) throw new Bad("softStop must be smaller than hardStop");
    const until = b.days === undefined && old && o.until > L.now ? o.until : L.now + Math.round(days * 86400); ixs = [S.I.runner(pid, { owner: user, pack: id, runner: i, agent, until, mask, ...v })]; out = { pack: id, runner: i, agent, until, budget: usd(v.budget), leverage: v.lev / 100, softStop: v.soft / 1e4, hardStop: v.hard / 1e4, profitShare: v.perf / 1e4 };
  } else if (a === "cut" || a === "rearm") { const { id, k, B } = await mine(), i = seat(k, b.runner); ixs = [S.I[a](pid, B, { owner: user, pack: id, k, runner: i })]; out = { pack: id, runner: i }; }
  else if (a === "flatten") { const { id, k, B } = await mine(); ixs = [S.I.flatten(pid, B, { owner: user, pack: id, k })]; out = { pack: id }; }
  else if (a === "close") { const { id, k } = await mine(); if (k.cash !== 0n || k.slots.some((s) => s !== 255)) throw why("NotFlat"); ixs = [S.I.close(pid, { owner: user, pack: id })]; out = { pack: id }; }
  else if (a === "claim") { const { id, L, k, B } = await pack(), i = seat(k, b.runner), r = k.runners[i], e = M.runnerEq(B, k, r, L.px); if (L.now < r.lastFee + 604800) throw new Bad(`the next payment opens in ${Math.ceil((r.lastFee + 604800 - L.now) / 3600)} hours`, 409, "Early"); const base = e === null ? 0n : e < r.budget + r.realized ? e : r.budget + r.realized; if (base <= r.feeHwm || !r.perf) throw new Bad("no new closed profit to share", 409, "Nothing"); ixs = [S.ataIx(user, S.USDC, r.agent), S.I.claim(pid, B, { caller: user, pack: id, k, runner: i })]; out = { pack: id, runner: i, agent: r.agent, usdc: usd(((base - r.feeHwm) * BigInt(r.perf)) / M.BPS) }; }
  else if (a === "list") { const name = String(b.name || "").trim(), link = String(b.link || "").trim(); if (!name || new TextEncoder().encode(name).length > 32) throw new Bad("name must hold 1 to 32 characters"); if (link && !/^https:\/\/[^\s"'<>]{4,88}$/.test(link)) throw new Bad("link must start with https://"); const fee = part(b.fee ?? 0, 0, 0.3, "fee"); ixs = [S.I.list(pid, { agent: user, fee, name, link })]; out = { agent: user, name, link, fee: fee / 1e4 }; }
  else if (a === "lpIn") { const L = await snap(env), B = L.b, u = amt(b.amount, 6, "amount"), e = M.vaultValue(B, L.px, true); if (B.paused) throw why("IsPaused"); if (e === null) throw why("Unsettled"); await enough(u); if (e + u > B.poolCap) throw new Bad(`the vault takes ${usd(B.poolCap > e ? B.poolCap - e : 0n).toFixed(2)} USDC more for now`, 409, "OverCap"); const n = (u * (B.shares + 1000n)) / (e + 1n); ixs = [S.I.lpIn(pid, B, { user, amount: u, min: (n * (M.BPS - slip(b.slippage))) / M.BPS })]; out = { usdc: usd(u), shares: n.toString() }; }
  else if (a === "lpOut") { const L = await snap(env), B = L.b, x = await c.account(S.lpOf(pid, user)); if (!x) throw new Bad("this wallet has nothing in the vault", 400, "Balance"); const l = S.decodeLp(x.data), e = M.vaultValue(B, L.px, false); if (L.now < l.since + S.HOLD) throw new Bad(`this deposit can leave in ${Math.ceil((l.since + S.HOLD - L.now) / 3600)} hours`, 409, "Held"); if (e === null) throw why("Unsettled"); let n = b.amount === "all" || b.amount === undefined ? l.shares : (amt(b.amount, 6, "amount") * (B.shares + 1000n)) / e; if (n > l.shares) n = l.shares; if (n === 0n) throw new Bad("this wallet has nothing in the vault", 400, "Balance"); const v = (n * e) / (B.shares + 1000n); ixs = [S.ataIx(user, S.USDC, user), S.I.lpOut(pid, B, { user, shares: n, min: (v * (M.BPS - slip(b.slippage))) / M.BPS })]; out = { shares: n.toString(), usdc: usd(v) }; }
  else if (a === "burn") { const L = await snap(env), B = L.b; if (!B.token) throw new Bad("the token is not linked yet", 409); if (!B.startTime) throw why("NoSale"); const mint = await c.account(B.token), prog = new S.PublicKey(mint.owner), need = M.mulq(L.pot, S.burnRate(B, L.now)), h = await c.account(S.ata(B.token, user, prog)); if (!h || S.tokenAmount(h.data) < need) throw new Bad("not enough tokens in this wallet for the lot", 400, "Balance"); ixs = [S.ataIx(user, S.USDC, user), S.I.burnBuy(pid, B, { user, tokenProgram: prog, min: L.pot, max: need + need / 50n + 1n })]; out = { sale: Number(B.sales), usdc: usd(L.pot), tokens: usd(need) }; }
  else if (a === "swap") return swap(env, user, b.amount);
  else throw new Bad("action must be trade, cross, claim, list, open, fund, withdraw, runner, cut, rearm, flatten, close, lpIn, lpOut, burn or swap");

  const [{ blockhash, lastValidBlockHeight }, table, sol] = await Promise.all([c.blockhash(), tableOf(c, cfg), c.balance(user)]); if (sol < 100000) throw new Bad("this key needs a little SOL for the network fee", 400, "NoSol");
  const mk = (u) => S.buildTx({ payer: user, blockhash, ixs, table, units: u, microLamports: 30000 });
  const sim = (await c.call("simulateTransaction", [S.b64(mk(units).serialize()), { encoding: "base64", sigVerify: false, commitment: "confirmed" }])).value; if (sim.err) { const e = S.explain(sim.err, sim.logs); if (!e.code) console.error("prepare", a, JSON.stringify(sim.err), (sim.logs || []).slice(-4).join(" | ")); throw new Bad(e.code ? e.message : "the network refused this transaction, try again", 409, e.code || undefined); }
  units = Math.min(400000, Math.ceil((sim.unitsConsumed || 200000) * 1.3) + 15000); return { ...out, transaction: S.b64(mk(units).serialize()), lastValidBlockHeight };
}
let tableMemo = null; async function tableOf(c, cfg) { if (!cfg.table) return undefined; if (tableMemo && tableMemo.k === cfg.table) return tableMemo.v; const v = await c.table(cfg.table); if (v) tableMemo = { k: cfg.table, v }; return v || undefined; }

/** SOL to USDC through Raydium, for a wallet that only holds SOL. */
async function swap(env, user, amount) {
  const inp = amt(amount, 9, "amount"), base = env.SWAP_API || "https://transaction-v1.raydium.io", SOL = "So11111111111111111111111111111111111111112"; let q, t;
  try { q = await (await fetch(`${base}/compute/swap-base-in?inputMint=${SOL}&outputMint=${S.USDC}&amount=${inp}&slippageBps=50&txVersion=V0`)).json(); if (!q.success) throw 0; t = await (await fetch(`${base}/transaction/swap-base-in`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ computeUnitPriceMicroLamports: "50000", swapResponse: q, txVersion: "V0", wallet: user, wrapSol: true, unwrapSol: false }) })).json(); if (!t.success || !t.data || t.data.length !== 1) throw 0; } catch { throw new Bad("the SOL to USDC swap is not available right now", 503); }
  return { sol: Number(inp) / 1e9, usdc: Number((q.data || q).outputAmount) / 1e6, minUsdc: Number((q.data || q).otherAmountThreshold) / 1e6, transaction: t.data[0].transaction };
}

const RPC_ALLOW = new Set(["getLatestBlockhash", "getSignatureStatuses", "getBalance", "getAccountInfo", "getMultipleAccounts", "getTokenAccountBalance", "getBlockHeight", "getSlot", "simulateTransaction", "sendTransaction", "getMinimumBalanceForRentExemption"]);
async function proxy(env, q) { if (!q || !RPC_ALLOW.has(q.method)) return { jsonrpc: "2.0", id: (q && q.id) ?? null, error: { code: -32601, message: "method not allowed" } }; try { return { jsonrpc: "2.0", id: q.id ?? null, result: await chain(env).call(q.method, q.params || []) }; } catch (e) { return { jsonrpc: "2.0", id: q.id ?? null, error: { code: e.code || -32000, message: e.message, data: e.data } }; } }

/** { program, table, message, signature }: signed by the owner of the book, checked on chain. */
async function saveConfig(env, b) {
  const program = addr(b.program, "program"), table = addr(b.table, "table"), c = chain(env), x = await c.account(S.addrs(program).book); if (!x || x.owner !== program) throw new Bad("no book at this program"); const k = S.decodeBook(x.data), msg = `VARGO config\nprogram ${program}\ntable ${table}`;
  let ok = false; try { ok = nacl.sign.detached.verify(new TextEncoder().encode(msg), bs58.decode(String(b.signature)), bs58.decode(k.owner)); } catch {} if (!ok) throw new Bad("bad signature", 403);
  const cur = await getConfig(env); if (cur && cur.owner !== k.owner) throw new Bad("config locked", 403);
  const cfg = { program, table, owner: k.owner, at: Date.now() }; await env.DB.put("config", JSON.stringify(cfg)); await desk(env).configure(cfg); return cfg;
}

/** Leveraged trading is not offered there. Reading, closing and withdrawing stay open. */
const CLOSED = new Set(["US", "PR", "GU", "VI", "AS", "MP", "UM", "GB", "CA", "CU", "IR", "KP", "SY"]), RISK = new Set(["trade", "cross", "open", "fund", "runner", "lpIn"]);
export const guardPlace = (country, b) => { if (country && CLOSED.has(country) && RISK.has(b && b.action) && !b.reduce) throw new Bad("trading is not available in your country. Closing and withdrawing still work", 451, "Region"); };

export async function api(req, env, url) {
  const p = url.pathname, D = desk(env), q = Object.fromEntries(url.searchParams), ip = req.headers.get("cf-connecting-ip") || "local", land = req.headers.get("cf-ipcountry");
  const body = async () => { try { const b = await req.json(); if (!b || typeof b !== "object") throw 0; return b; } catch { throw new Bad("bad json"); } }, heavy = async (n) => { if (!(await D.limit(p.split("/")[2].slice(0, 20) + ":" + ip, n))) throw new Bad("slow down", 429); }, or = (x, m) => { if (!x) throw new Bad(m, 404); if (x.error) throw new Bad(x.error, 409, x.code); return x; };
  if (req.method === "POST") {
    if (p === "/api/prepare") { await heavy(120); const b = await body(); guardPlace(land, b); return prepare(env, b); }
    if (p === "/api/send") { await heavy(120); const b = await body(); let raw; try { raw = S.unb64(b.transaction); } catch { throw new Bad("bad transaction"); } try { const signature = await chain(env).sendRaw(raw, { ms: 45000 }); await D.touch(); return { signature, status: "confirmed" }; } catch (e) { if (e.code === "Timeout") return { signature: e.sig, status: "pending" }; throw new Bad(e.message, 409, e.code || undefined); } }
    if (p === "/api/trace") { await heavy(60); const b = await body(); b.runner = int(b.runner, 0, 15, "runner"); return or(await D.addTrace(b)); }
    if (p === "/api/league") { await heavy(120); return or(await D.play(await body())); }
    if (p === "/api/rpc") { await heavy(200); return proxy(env, await body()); }
    if (p === "/api/config") { await heavy(10); return saveConfig(env, await body()); }
    if (p === "/api/run") { if (!env.LOCAL) throw new Bad("not found", 404); return D.tick(true); }
    throw new Bad("not found", 404);
  }
  if (p === "/api/config") { const c = await getConfig(env); return { deployed: !!c, ...c, usdc: S.USDC, explorer: S.EXPLORER, token: env.CA || null }; }
  if (p === "/api/markets") { await heavy(240); return D.markets(); }
  if (p === "/api/vault") { await heavy(240); return D.vault(); }
  if (p === "/api/quote") { await heavy(240); return quote(env, q); }
  if (p === "/api/rounds") { await heavy(240); return D.rounds(); }
  if (p === "/api/chart") { await heavy(120); return D.chart(String(q.market || "").toUpperCase(), Math.min(30, Math.max(1, Number(q.days) || 1))); }
  if (p === "/api/stats") return D.stats();
  if (p === "/api/ranks") { await heavy(120); return D.ranks(); }
  if (p === "/api/league") { await heavy(120); return D.board(); }
  if (p === "/api/feed") { await heavy(240); return { events: await D.feed({ pack: q.pack && normAddr(q.pack), who: q.who && normAddr(q.who) }) }; }
  if (p === "/api/burn") return D.burn();
  if (p.startsWith("/api/pack/")) { await heavy(240); const [id, more] = p.slice(10).split("/"); return or(more === "alerts" ? await D.alerts(addr(id, "pack")) : await D.pack(addr(id, "pack")), "no pack at this address"); }
  if (p.startsWith("/api/agent/")) { await heavy(120); return D.agent(addr(p.slice(11), "agent")); }
  if (p.startsWith("/api/trace/")) { await heavy(120); return or(await D.proof(p.slice(11).toLowerCase()), "no trace with this hash"); }
  if (p.startsWith("/api/wallet/")) { await heavy(120); return D.wallet(addr(p.slice(12), "wallet")); }
  if (p === "/api/status") { const h = await D.health(); let sol = null; if (h.keeper.address) try { sol = (await chain(env).balance(h.keeper.address)) / 1e9; } catch {} return { ok: !h.error && Date.now() - h.tick < 180000, rpc: env.SOL_RPC ? "private" : "public", ...h, keeper: { ...h.keeper, sol } }; }
  throw new Bad("not found", 404);
}

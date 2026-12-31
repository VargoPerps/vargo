// One object for the whole project: the live book, the event index, the keeper, the traces and the paper league.
import { DurableObject } from "cloudflare:workers"; import nacl from "tweetnacl"; import bs58 from "bs58";
import * as S from "../shared/sdk.js";
import { Chain, fail } from "../shared/rpc.js";
import { merkle } from "../shared/merkle.js";
import { League } from "./league.js";
const { M, usd, px8 } = S, IDLE = 60000, BUSY = 10000, STATE = ["", "active", "halved", "closed"];
const sz = (x) => Number(x) / 1e8, now = () => Math.floor(Date.now() / 1000);

export class Desk extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env); this.sql = ctx.storage.sql; this.c = new Chain(env.SOL_RPC || S.PUBLIC_RPC); this.queue = Promise.resolve();
    this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS events (sig TEXT, idx INTEGER, kind TEXT, pack TEXT, who TEXT, market INTEGER, json TEXT, slot INTEGER, ts INTEGER, PRIMARY KEY (sig, idx));
      CREATE INDEX IF NOT EXISTS events_pack ON events (pack, slot); CREATE INDEX IF NOT EXISTS events_who ON events (who, slot);
      CREATE TABLE IF NOT EXISTS packs (id TEXT PRIMARY KEY, owner TEXT, at INTEGER, open INTEGER);
      CREATE INDEX IF NOT EXISTS packs_owner ON packs (owner);
      CREATE TABLE IF NOT EXISTS agents (id TEXT PRIMARY KEY, name TEXT, link TEXT, fee INTEGER, at INTEGER);
      CREATE TABLE IF NOT EXISTS seats (pack TEXT, runner INTEGER, agent TEXT, fills INTEGER, volume REAL, crossed REAL, fees REAL, last INTEGER, PRIMARY KEY (pack, runner, agent));
      CREATE TABLE IF NOT EXISTS traces (leaf TEXT PRIMARY KEY, pack TEXT, runner INTEGER, agent TEXT, at INTEGER, note TEXT, signature TEXT, root TEXT);
      CREATE INDEX IF NOT EXISTS traces_agent ON traces (agent, at);
      CREATE TABLE IF NOT EXISTS roots (root TEXT PRIMARY KEY, sig TEXT, count INTEGER, ts INTEGER);
      CREATE TABLE IF NOT EXISTS todo (sig TEXT PRIMARY KEY, slot INTEGER, ts INTEGER);
      CREATE TABLE IF NOT EXISTS points (market INTEGER, ts INTEGER, price REAL, PRIMARY KEY (market, ts));
      CREATE TABLE IF NOT EXISTS spend (day INTEGER PRIMARY KEY, n INTEGER);
      CREATE TABLE IF NOT EXISTS rl (k TEXT PRIMARY KEY, n INTEGER, exp INTEGER);`);
    this.league = new League(this);
  }
  get(k, d = null) { const r = this.sql.exec("SELECT v FROM meta WHERE k=?", k).toArray()[0]; return r ? JSON.parse(r.v) : d; }
  set(k, v) { this.sql.exec("INSERT OR REPLACE INTO meta VALUES (?,?)", k, JSON.stringify(v)); }
  rows(q, ...a) { return this.sql.exec(q, ...a).toArray(); }
  limit(key, perMin) { const t = now(), k = key + ":" + Math.floor(t / 60); if (Math.random() < 0.02) this.sql.exec("DELETE FROM rl WHERE exp<?", t); this.sql.exec("INSERT INTO rl VALUES (?,1,?) ON CONFLICT(k) DO UPDATE SET n=n+1", k, t + 120); return this.sql.exec("SELECT n FROM rl WHERE k=?", k).one().n <= perMin; }
  get pid() { const c = this.get("config"); return c && c.program; }

  // ------------------------------------------------------------ loop
  async wake(ms) { const a = await this.ctx.storage.getAlarm(); if (!a || a > Date.now() + ms) await this.ctx.storage.setAlarm(Date.now() + ms); return true; }
  async poke() { return this.wake(BUSY); }
  /** After a transaction: forget the cached state, index soon, and be there when its round closes. */
  async touch() { this.st = null; this.syncAt = 0; return this.wake(1200); }
  async configure(cfg) { this.set("config", cfg); this.st = null; this.keys = null; return this.wake(50); }
  async alarm() { let next = IDLE; try { await this.tick(); next = this.nextIn(); } catch (e) { this.set("error", { at: Date.now(), why: String(e.message || e).slice(0, 200) }); next = BUSY; } await this.ctx.storage.setAlarm(Date.now() + next); }
  /** Milliseconds to the next look: just after the next round that has orders, 10 seconds while something is open, a minute otherwise. */
  nextIn() {
    const L = this.st; if (!L) return IDLE; const t = L.now + (Date.now() - this.stAt) / 1000; let n = this.busy ? BUSY : IDLE;
    for (const m of L.b.markets) for (const r of m.rounds) if (r.count && !r.done && t <= M.closeOf(r.id) + M.GRACE) n = Math.min(n, Math.max(700, (M.closeOf(r.id) - t) * 1000 + 600)); return n;
  }
  async tick(force) {
    if (this.ticking) return this.ticking;
    return (this.ticking = (async () => {
      if (!this.pid) { this.set("tick", Date.now()); this.league.run(); return this.health(); }
      const jobs = [["index", 0, () => this.index()], ["settle", 0, () => this.settleRounds()], ["guard", 0, () => this.guard()], ["marks", 300, () => this.marks()], ["points", 0, () => this.record()], ["traces", 3600, () => this.postTraces()], ["pot", 600, () => this.pot()], ["ratio", 6 * 3600, () => this.multipliers()], ["league", 0, () => this.league.run()]];
      for (const [name, every, fn] of jobs) { if (!force && Date.now() - this.get("job:" + name, 0) < every * 1000) continue; try { const r = await fn(); this.set("job:" + name, Date.now()); this.set("jobError:" + name, null); if (r !== undefined) this.set("jobResult:" + name, r); } catch (e) { this.set("jobError:" + name, { at: Date.now(), why: String(e.message || e).slice(0, 200) }); } }
      this.set("tick", Date.now()); this.set("error", null); return this.health();
    })().finally(() => { this.ticking = null; }));
  }

  // ------------------------------------------------------------ live state
  /** Book, prices and every open pack at one moment. Kept 2 seconds. */
  async live(fresh) {
    if (!this.pid) return null; if (!fresh && this.st && Date.now() - this.stAt < 2000) return this.st; if (this.reading) return this.reading;
    return (this.reading = (async () => {
      const ids = this.rows("SELECT id FROM packs WHERE open=1").map((r) => r.id), s = await this.c.state(this.pid, this.keys, ids); if (!s) return null; this.keys = s.keys; const packs = new Map();
      ids.forEach((id, i) => { const a = s.more[i]; if (S.isPack(a, this.pid)) packs.set(id, S.decodePack(a.data)); else if (!a || !a.data.length) this.sql.exec("UPDATE packs SET open=0 WHERE id=?", id); });
      this.busy = [...packs.values()].some((k) => k.pending > 0n || k.slots.some((x) => x !== 255)); this.st = { ...s, keys: undefined, more: undefined, packs }; this.stAt = Date.now(); return this.st;
    })().finally(() => { this.reading = null; }));
  }
  /** What the API needs for one order: no BigInt is lost on the way, the object stays in this process. */
  async snapshot(pack) { const L = await this.live(true); if (!L) return null; let k = pack && L.packs.get(pack); if (pack && !k) { const a = await this.c.account(pack); if (S.isPack(a, this.pid)) k = S.decodePack(a.data); } const px = {}; for (const i in L.px) { const p = L.px[i]; px[i] = p && { spot: p.spot, mark: p.mark, deep: p.deep, ok: p.ok, cross: p.cross(L.now) }; } return { b: L.b, px, now: L.now, pot: L.pot, held: L.held, k: k || null }; }
  sym(i, L = this.st) { return L && L.b.markets[i] ? L.b.markets[i].symbol : null; }
  async markets() {
    const L = await this.live(); if (!L) return { deployed: false, markets: [] }; const mul = this.get("ratio", {});
    return { deployed: true, at: L.now, paused: L.b.paused, markets: L.b.markets.map((m) => { const p = L.px[m.id], i = S.MARKETS.find((x) => x.symbol === m.symbol) || {}, ro = M.room(L.b, m, L.px), part = Math.max(-1, Math.min(1, (Number(m.skew) * Number(m.mark)) / 1e16 / (Number(m.cap) / 1e6))); return { id: m.id, symbol: m.symbol, name: i.name || m.symbol, stock: m.stock, price: p ? px8(p.spot) : null, mark: p ? px8(p.mark) : null, share: p ? px8(p.spot) / (mul[m.id] || 1) : null, change24h: this.change(m.id, p && px8(p.mark)), open: !!(p && p.ok) && !m.paused && !L.b.paused, live: !!(p && p.deep), paused: m.paused || L.b.paused, leverage: m.lev / 100, maintenance: m.mmr / 1e4, takerFee: m.taker / 1e4, crossFee: m.cross / 1e4, fundingPerDay: (part * m.funding) / 1e4, openInterest: (Number(m.oi) * Number(m.mark)) / 1e16, skew: (Number(m.skew) * Number(m.mark)) / 1e16, room: { buy: usd(ro.buy), sell: usd(ro.sell), cross: usd(ro.cross) }, pool: m.pool, mint: m.mint }; }) };
  }
  ago(id, s) { const r = this.rows("SELECT price, ts FROM points WHERE market=? AND ts<=? ORDER BY ts DESC LIMIT 1", id, now() - s)[0]; return r && r.ts > now() - s * 1.5 ? r.price : null; }
  change(id, p) { const o = this.ago(id, 86400); return o && p ? p / o - 1 : null; }
  async vault() {
    const L = await this.live(); if (!L) return { deployed: false }; const { b, px } = L, v = M.vaultNow(b, px), lo = M.vaultValue(b, px, false), eq = lo ?? v.equity, day = this.rows("SELECT json FROM events WHERE kind='fill' AND ts>?", now() - 86400).reduce((a, r) => a + JSON.parse(r.json).fee, 0);
    return { deployed: true, at: L.now, equity: usd(v.equity), cap: usd(b.poolCap), exposure: usd(v.expo), maxExposure: b.expo / 1e4, openInterest: usd(v.oi), buffer: b.buffer / 1e4, shares: b.shares.toString(), sharePrice: usd(S.sharePrice(b, eq)), protocolShare: b.protocol / 1e4, fees24h: day, badDebt: usd(b.badDebt), settled: lo !== null, holdHours: 24, held: usd(L.held), packsCash: usd(b.cash), feesDue: usd(b.due), setupDone: b.setupDone, owner: b.owner, keeper: b.keeper, markets: b.markets.map((m) => ({ market: m.symbol, position: -sz(m.skew), exposure: (-Number(m.skew) * Number(m.mark)) / 1e16 })) };
  }
  /** A pack as people read it. */
  show(id, k, L) {
    const { b, px } = L, R = M.risk(b, k, px, false), safe = M.risk(b, k, px, true), gross = M.grossMargin(b, k, px), free = safe.eq - safe.im - k.pending, pos = (list) => list.map((p, i) => { if (p.size === 0n) return null; const m = b.markets[k.slots[i]], y = px[m.id]; return { market: m.symbol, side: p.size > 0n ? "long" : "short", size: sz(p.size), notional: y ? usd(M.notional(p.size, y.mark)) : null, mark: y ? px8(y.mark) : null, result: y ? usd(M.result(p, y.mark, m.fund)) : null }; }).filter(Boolean);
    return {
      address: id, index: k.index, owner: k.owner, equity: usd(R.eq), cash: usd(k.cash), deposited: usd(k.netIn), result: usd(R.eq - k.netIn), free: usd(free > 0n ? free : 0n), netMargin: usd(R.im), separateMargin: usd(gross), saved: usd(gross > R.im ? gross - R.im : 0n), maintenance: usd(R.mm), reserved: usd(k.pending), health: R.mm > 0n ? Number(R.eq) / Number(R.mm) : null, settled: R.ok, paidToAgents: usd(k.paid), since: k.since, positions: pos(k.real),
      runners: k.runners.map((r) => { const e = M.runnerEq(b, k, r, px), h = r.hwm; return { id: r.id, agent: r.agent, name: this.nameOf(r.agent), state: L.now > r.until ? "expired" : STATE[r.state], until: r.until, budget: usd(r.budget), leverage: r.lev / 100, markets: b.markets.filter((m) => (r.mask >> m.id) & 1).map((m) => m.symbol), softStop: r.soft / 1e4, hardStop: r.hard / 1e4, profitShare: r.perf / 1e4, equity: e === null ? null : usd(e), high: usd(h), result: e === null ? null : usd(e - r.budget), drawdown: e === null || h <= 0n ? null : Math.max(0, 1 - Number(e) / Number(h)), softAt: usd(M.stopAt(h, r.soft)), hardAt: usd(M.stopAt(h, r.hard)), order: r.order && L.now <= M.closeOf(r.order.round) + M.GRACE ? { market: this.sym(r.order.market, L), side: r.order.size > 0n ? "buy" : "sell", size: Math.abs(sz(r.order.size)), limit: r.order.limit ? px8(r.order.limit) : null, round: r.order.round, closes: M.closeOf(r.order.round), restToVault: r.order.rest } : null, positions: pos(r.pos) }; }),
    };
  }
  nameOf(a) { const r = this.rows("SELECT name FROM agents WHERE id=?", a)[0]; return r ? r.name : null; }
  async pack(id) { const L = await this.live(); if (!L) return null; let k = L.packs.get(id); if (!k) { const a = await this.c.account(id); if (!S.isPack(a, this.pid)) return null; k = S.decodePack(a.data); this.sql.exec("INSERT OR IGNORE INTO packs VALUES (?,?,?,1)", id, k.owner, k.since); this.st = null; } return { at: L.now, ...this.show(id, k, L), events: await this.feed({ pack: id, n: 60 }) }; }
  async wallet(u) {
    const L = await this.live(true); if (!L) return { address: u, packs: [], vault: null }; await this.sync(); const ids = Array.from({ length: 10 }, (_, i) => String(S.packOf(this.pid, u, i))), r = await this.c.accounts([u, S.ata(S.USDC, u), S.lpOf(this.pid, u), ...ids]), b = L.b, lo = M.vaultValue(b, L.px, false), p = S.sharePrice(b, lo ?? M.vaultNow(b, L.px).equity), l = r[2] && r[2].data.length ? S.decodeLp(r[2].data) : null, packs = [];
    ids.forEach((id, i) => { const a = r[3 + i]; if (S.isPack(a, this.pid)) packs.push(this.show(id, S.decodePack(a.data), L)); }); let free = 0; while (packs.some((x) => x.index === free)) free++;
    return { address: u, sol: r[0] ? r[0].lamports / 1e9 : 0, usdc: r[1] && r[1].data.length >= 72 ? usd(S.tokenAmount(r[1].data)) : 0, packs, nextIndex: free, vault: l && l.shares ? { shares: l.shares.toString(), value: usd((l.shares * p) / 1000000000n), unlocks: l.since + S.HOLD, ready: L.now >= l.since + S.HOLD } : null, seats: await this.seatsOf(u) };
  }
  async seatsOf(agent) { const L = await this.live(); const out = []; if (L) for (const [id, k] of L.packs) for (const r of k.runners) if (r.agent === agent) out.push({ pack: id, runner: r.id, state: STATE[r.state] }); return out; }
  async rounds() {
    const L = await this.live(); if (!L) return { rounds: [] }; const id = M.roundOf(L.now), wait = {}; for (const k of L.packs.values()) for (const r of k.runners) if (r.order && L.now <= M.closeOf(r.order.round)) { const x = (wait[r.order.market + ":" + r.order.round] ||= { buy: 0, sell: 0, orders: 0 }); x.orders++; x[r.order.size > 0n ? "buy" : "sell"] += Math.abs(sz(r.order.size)); }
    return { at: L.now, seconds: M.STEP, next: id, closes: M.closeOf(id), waiting: Object.entries(wait).map(([q, x]) => { const [m, r] = q.split(":").map(Number); return { market: this.sym(m, L), round: r, closes: M.closeOf(r), ...x }; }), settled: this.rows("SELECT * FROM events WHERE kind='round' ORDER BY slot DESC, idx DESC LIMIT 40").map((r) => this.view(r)) };
  }
  async chart(symbol, days) { const L = await this.live(), m = L && L.b.markets.find((x) => x.symbol === symbol); if (!m) return { points: [] }; const rows = this.rows("SELECT ts, price FROM points WHERE market=? AND ts>=? ORDER BY ts", m.id, now() - days * 86400), step = Math.max(1, Math.floor(rows.length / 400)); return { symbol, points: rows.filter((_, i) => i % step === 0 || i === rows.length - 1).map((r) => [r.ts, r.price]) }; }
  async record() { const L = await this.live(); if (!L) return; const ts = Math.floor(Date.now() / 300000) * 300; for (const m of L.b.markets) { const p = L.px[m.id]; if (p && p.deep) this.sql.exec("INSERT OR REPLACE INTO points VALUES (?,?,?)", m.id, ts, px8(p.mark)); } this.sql.exec("DELETE FROM points WHERE ts<?", ts - 60 * 86400); }
  /** Dividends and splits: tokenized stocks carry a multiplier in their mint. */
  async multipliers() { const L = await this.live(); if (!L) return; const r = await this.c.accounts(L.b.markets.map((m) => m.mint)), o = {}; r.forEach((a, i) => { o[i] = a ? S.multiplierOf(a.data, L.now) : 1; }); this.set("ratio", o); return o; }

  // ------------------------------------------------------------ events
  async index() { if (this.indexing) return this.indexing; return (this.indexing = this._index().finally(() => { this.indexing = null; })); }
  async _index() {
    const book = String(S.addrs(this.pid).book), last = this.get("last"); let before, got = [];
    for (let i = 0; i < 10; i++) { const l = await this.c.call("getSignaturesForAddress", [book, { limit: 1000, ...(before ? { before } : {}), ...(last ? { until: last } : {}), commitment: "confirmed" }]); got.push(...l); if (l.length < 1000) break; before = l[l.length - 1].signature; }
    for (const x of got) if (!x.err) this.sql.exec("INSERT OR IGNORE INTO todo VALUES (?,?,?)", x.signature, x.slot, x.blockTime || now()); if (got.length) this.set("last", got[0].signature);
    let n = 0; for (const r of this.rows("SELECT * FROM todo ORDER BY slot LIMIT 40")) { const t = await this.c.call("getTransaction", [r.sig, { encoding: "json", maxSupportedTransactionVersion: 0, commitment: "confirmed" }]); if (!t) { if (now() - r.ts > 600) this.sql.exec("DELETE FROM todo WHERE sig=?", r.sig); continue; } S.parseEvents(this.pid, t.meta && t.meta.logMessages).forEach((e, i) => { this.save(e, r, i); n++; }); this.sql.exec("DELETE FROM todo WHERE sig=?", r.sig); }
    return n;
  }
  save(e, r, i) {
    const j = {}, U$ = ["usdc", "fee", "realized", "budget", "equity", "closed"], P = ["price", "limit", "vaultPrice"], Q = ["size", "matched", "toVault"], X = ["runner", "how", "round", "rest", "orders", "dropped", "until", "mask", "lev", "soft", "hard", "perf", "state", "sale", "root", "count"];
    for (const k of U$) if (e[k] !== undefined) j[k] = e.kind === "listed" ? e[k] / 1e4 : usd(e[k]); for (const k of P) if (e[k] !== undefined) j[k] = px8(e[k]); for (const k of Q) if (e[k] !== undefined) j[k] = sz(e[k]); for (const k of X) if (e[k] !== undefined) j[k] = e[k]; if (e.shares !== undefined) j.shares = e.shares.toString(); if (e.tokens !== undefined) j.tokens = usd(e.tokens); if (e.kind === "state") j.state = STATE[e.state];
    if (this.rows("SELECT 1 FROM events WHERE sig=? AND idx=?", r.sig, i).length) return; this.sql.exec("INSERT INTO events VALUES (?,?,?,?,?,?,?,?,?)", r.sig, i, e.kind, e.pack ?? null, e.agent ?? e.who ?? null, e.market ?? null, JSON.stringify(j), r.slot, r.ts);
    if (e.kind === "opened") this.sql.exec("INSERT INTO packs VALUES (?,?,?,1) ON CONFLICT(id) DO UPDATE SET open=1", e.pack, e.who, r.ts), (this.st = null);
    if (e.kind === "fill") { const v = usd(M.notional(e.size, e.price)); this.sql.exec("INSERT INTO seats VALUES (?,?,?,1,?,?,?,?) ON CONFLICT(pack, runner, agent) DO UPDATE SET fills=fills+1, volume=volume+excluded.volume, crossed=crossed+excluded.crossed, fees=fees+excluded.fees, last=excluded.last", e.pack, e.runner, e.agent, v, e.how === "cross" ? v : 0, usd(e.fee), r.ts); }
    if (e.kind === "traces") this.sql.exec("INSERT OR IGNORE INTO roots VALUES (?,?,?,?)", e.root, r.sig, e.count, r.ts); if (e.kind === "listed") this.relist = [...(this.relist || []), e.agent];
  }
  async sync() { if (Date.now() - (this.syncAt || 0) > 5000 && this.pid) { this.syncAt = Date.now(); try { await this.index(); await this.names(); } catch {} } }
  async names() { const l = this.relist || []; if (!l.length) return; this.relist = []; const r = await this.c.accounts(l.map((a) => S.agentOf(this.pid, a))); r.forEach((a, i) => { if (a && a.data[0] === 5) { const x = S.decodeAgent(a.data); this.sql.exec("INSERT OR REPLACE INTO agents VALUES (?,?,?,?,?)", l[i], x.name, x.link, x.fee, x.at); } }); }
  view(r) { return { signature: r.sig, kind: r.kind, pack: r.pack, who: r.who, market: r.market === null ? null : this.sym(r.market), time: r.ts, ...JSON.parse(r.json) }; }
  async feed({ pack, who, n = 100 } = {}) { await this.sync(); await this.live(); const q = pack ? ["pack=?", [pack]] : who ? ["who=?", [who]] : ["kind IN ('fill','round','state','liquidated','lp-in','lp-out','paid','burn','opened','listed')", []]; return this.rows(`SELECT * FROM events WHERE ${q[0]} ORDER BY slot DESC, idx DESC LIMIT ${n}`, ...q[1]).map((r) => this.view(r)); }
  /** What an owner should look at: stops, liquidations, thin margin, seats about to expire. */
  async alerts(id) {
    const x = await this.pack(id); if (!x) return null; const a = []; if (x.health !== null && x.health < 1.5) a.push({ level: "high", text: `equity is ${x.health.toFixed(2)}x the maintenance margin`, at: x.at }); for (const r of x.runners) { if (r.state === "active" && r.drawdown !== null && r.equity < r.softAt * 1.02) a.push({ level: "medium", runner: r.id, text: "close to its soft stop", at: x.at }); if (r.state !== "closed" && r.until - x.at < 86400) a.push({ level: "low", runner: r.id, text: r.until < x.at ? "its seat has expired" : "its seat expires within a day", at: x.at }); }
    for (const e of x.events) if (e.kind === "liquidated") a.push({ level: "high", text: `liquidated, ${e.closed.toFixed(0)} USDC closed`, at: e.time, signature: e.signature }); else if (e.kind === "state" && e.state !== "active") a.push({ level: e.state === "closed" ? "high" : "medium", runner: e.runner, text: e.state === "closed" ? "closed" : "soft stop: its limits are halved", at: e.time, signature: e.signature }); return { pack: id, alerts: a.sort((p, q) => q.at - p.at).slice(0, 40) };
  }
  async stats() { await this.sync(); const L = await this.live(); if (!L) return { deployed: false }; const b = L.b, v = M.vaultNow(b, L.px), one = (q) => this.sql.exec(q).one().n; let runners = 0, net = 0n, gross = 0n; for (const k of L.packs.values()) { runners += k.runners.filter((r) => r.state !== 3).length; net += M.risk(b, k, L.px, false).im; gross += M.grossMargin(b, k, L.px); } return { deployed: true, volume: usd(b.volume), crossed: usd(b.crossed), trades: Number(b.trades), fees: usd(b.fees), openInterest: usd(v.oi), vault: usd(v.equity), packs: L.packs.size, runners, agents: one("SELECT COUNT(DISTINCT agent) AS n FROM seats"), marginSaved: usd(gross > net ? gross - net : 0n), rounds: one("SELECT COUNT(*) AS n FROM events WHERE kind='round'"), traces: Number(b.traceN), burned: usd(b.burned), markets: b.markets.length }; }

  // ------------------------------------------------------------ agents
  /** Ranked on what their seats did on chain, nothing else. */
  async ranks() {
    await this.sync(); const L = await this.live(); if (!L) return { agents: [] }; const by = new Map(), of = (a) => { if (!by.has(a)) by.set(a, { agent: a, fills: 0, volume: 0, crossed: 0, fees: 0, seats: 0, budget: 0, result: 0, drawdown: 0, last: 0 }); return by.get(a); };
    for (const r of this.rows("SELECT agent, SUM(fills) AS f, SUM(volume) AS v, SUM(crossed) AS c, SUM(fees) AS e, MAX(last) AS l FROM seats GROUP BY agent")) Object.assign(of(r.agent), { fills: r.f, volume: r.v, crossed: r.c, fees: r.e, last: r.l });
    for (const k of L.packs.values()) for (const r of k.runners) { const x = of(r.agent), e = M.runnerEq(L.b, k, r, L.px); x.seats++; x.budget += usd(r.budget); if (e !== null) { x.result += usd(e - r.budget); if (r.hwm > 0n) x.drawdown = Math.max(x.drawdown, 1 - Number(e) / Number(r.hwm)); } }
    const meta = new Map(this.rows("SELECT * FROM agents").map((r) => [r.id, r])); for (const a of meta.keys()) of(a);
    const list = [...by.values()].map((x) => { const m = meta.get(x.agent); return { ...x, return: x.budget ? x.result / x.budget : 0, name: m ? m.name : null, link: m ? m.link : null, profitShare: m ? m.fee / 1e4 : null, listed: !!m }; }); return { agents: list.sort((p, q) => (q.fills >= 5) - (p.fills >= 5) || q.return - p.return || q.volume - p.volume).slice(0, 200).map((x, i) => ({ rank: i + 1, ...x })) };
  }
  async agent(a) { const r = (await this.ranks()).agents.find((x) => x.agent === a); return { agent: a, ...(r || {}), seats: await this.seatsOf(a), fills: (await this.feed({ who: a, n: 100 })).filter((e) => e.kind === "fill"), traces: this.rows("SELECT leaf, pack, runner, at, note, root FROM traces WHERE agent=? ORDER BY at DESC LIMIT 50", a), league: this.league.of(a) }; }

  play(b) { return this.league.act(b); } board() { return this.league.board(); }

  // ------------------------------------------------------------ traces
  async addTrace(b) {
    const L = await this.live(); if (!L) return { error: "the program is not deployed yet" }; const k = L.packs.get(b.pack), r = k && k.runners[b.runner], note = String(b.note || ""); if (!r || r.agent !== b.agent) return { error: "this agent has no such seat" }; if (!note || note.length > 2000) return { error: "a trace holds 1 to 2000 characters" }; if (!(Math.abs(now() - b.at) < 600 || this.env.LOCAL)) return { error: "the time of this trace is too far from now" };
    const msg = new TextEncoder().encode(S.traceMessage(b.pack, b.runner, b.at, note)); let ok = false; try { ok = nacl.sign.detached.verify(msg, bs58.decode(String(b.signature)), bs58.decode(b.agent)); } catch {} if (!ok) return { error: "bad signature" };
    const leaf = hex(await sha(msg)); this.sql.exec("INSERT OR IGNORE INTO traces VALUES (?,?,?,?,?,?,?,NULL)", leaf, b.pack, b.runner, b.agent, b.at, note, String(b.signature)); return { leaf, next: Math.ceil((this.get("job:traces", 0) + 3600000 - Date.now()) / 60000) };
  }
  /** Once an hour: one Merkle root for every trace received since, written on chain. */
  async postTraces() { const l = this.rows("SELECT leaf FROM traces WHERE root IS NULL ORDER BY leaf LIMIT 2000").map((r) => r.leaf); if (!l.length) return 0; const { root } = await merkle(l), r = await this.relay(S.I.trace(this.pid, { keeper: this.key.publicKey, root: unhex(root), count: l.length })); if (r.error) throw new Error(r.error); for (const x of l) this.sql.exec("UPDATE traces SET root=? WHERE leaf=?", root, x); this.sql.exec("INSERT OR IGNORE INTO roots VALUES (?,?,?,?)", root, r.signature, l.length, now()); return l.length; }
  async proof(leaf) { const t = this.rows("SELECT * FROM traces WHERE leaf=?", leaf)[0]; if (!t) return null; if (!t.root) return { ...t, proof: null }; const { proof } = await merkle(this.rows("SELECT leaf FROM traces WHERE root=? ORDER BY leaf", t.root).map((r) => r.leaf), leaf), r = this.rows("SELECT * FROM roots WHERE root=?", t.root)[0]; return { ...t, proof, transaction: r && r.sig, committed: r && r.ts }; }

  // ------------------------------------------------------------ the pot
  async burn() { const L = await this.live(); if (!L) return { token: null }; const b = L.b, open = b.startTime > 0, r = S.burnRate(b, L.now); return { token: b.token, open, sale: Number(b.sales), lot: usd(L.pot), waiting: usd(b.due), minLot: 2, tokens: open ? usd(M.mulq(L.pot, r)) : null, tokensPerUsdc: open ? Number(r) / 2 ** 64 : null, startedAt: open ? b.startTime : null, burned: usd(b.burned), sold: usd(b.sold) }; }
  async pot() { const L = await this.live(true); if (!L) return; const b = L.b, me = { caller: this.key && this.key.publicKey }; if (!me.caller || !b.token) return; if (b.due + L.pot >= 2000000n && b.due > 0n) { const r = await this.relay(S.I.sweepPot(this.pid, me)); if (r.error) throw new Error(r.error); L.pot += b.due; } if (!b.startTime && L.pot >= 2000000n) { const r = await this.relay(S.I.burnOpen(this.pid, me)); if (r.error) throw new Error(r.error); this.st = null; return r.signature; } }

  // ------------------------------------------------------------ keeper
  get key() { if (!this.env.KEEPER_KEY) return null; return (this._key ||= S.Keypair.fromSecretKey(Uint8Array.from(JSON.parse(this.env.KEEPER_KEY)))); }
  /** One keeper transaction at a time, simulated first, within a daily limit. Returns { error } instead of throwing. */
  relay(ixs, units = 400000) {
    const job = this.queue.then(async () => {
      const k = this.key; if (!k) return { error: "no keeper key" }; const day = Math.floor(Date.now() / 864e5), n = (this.rows("SELECT n FROM spend WHERE day=?", day)[0] || { n: 0 }).n; if (n >= 4000) return { error: "daily limit reached" };
      try { const t = await this.table(), { blockhash } = await this.c.blockhash(), tx = S.buildTx({ payer: k.publicKey, blockhash, ixs: [].concat(ixs), table: t, units, microLamports: 5000 }); tx.sign([k]); const raw = tx.serialize(), sim = (await this.c.call("simulateTransaction", [S.b64(raw), { encoding: "base64", commitment: "confirmed" }])).value; if (sim.err) throw fail(sim.err, sim.logs); this.sql.exec("INSERT INTO spend VALUES (?,1) ON CONFLICT(day) DO UPDATE SET n=n+1", day); return { signature: await this.c.sendRaw(raw, { ms: 30000 }) }; }
      catch (e) { return { error: e.message, code: e.code }; }
    }); this.queue = job.catch(() => {}); return job;
  }
  async table() { const c = this.get("config"); if (!c.table) return undefined; return (this._table ||= (await this.c.table(c.table)) || undefined); }
  /** Settles every round that is over and has orders, with all the packs that are in it. */
  async settleRounds() {
    const L = await this.live(true); if (!L || !this.key) return; let n = 0; const why = [];
    for (const m of L.b.markets) for (const r of m.rounds) {
      if (!r.count || r.done || L.now < M.closeOf(r.id) || L.now > M.closeOf(r.id) + M.GRACE) continue; let packs = [...L.packs].filter(([, k]) => k.runners.some((x) => x.order && x.order.round === r.id && x.order.market === m.id)).map(([id]) => id), got = [...L.packs.values()].flatMap((k) => k.runners).filter((x) => x.order && x.order.round === r.id && x.order.market === m.id).length;
      if (got !== r.count) { await this.discover(); const F = await this.live(true); packs = [...F.packs].filter(([, k]) => k.runners.some((x) => x.order && x.order.round === r.id && x.order.market === m.id)).map(([id]) => id); }
      const q = await this.relay(S.I.settle(this.pid, L.b, { caller: this.key.publicKey, market: m.id, round: r.id, packs }), 600000); if (q.error) why.push(`${m.symbol} ${r.id}: ${q.code || q.error}`); else n++;
    }
    if (n) { this.st = null; await this.index(); } if (why.length) throw new Error(why.join(", ")); return n || undefined;
  }
  /** Packs opened without this site: read once from the chain. */
  async discover() { const l = await this.c.call("getProgramAccounts", [this.pid, { encoding: "base64", commitment: "confirmed", filters: [{ memcmp: { offset: 0, bytes: bs58.encode(Uint8Array.of(2)) } }] }]); for (const a of l) { const d = S.unb64(a.account.data[0]); if (d[0] === 2 && d.length >= 280) this.sql.exec("INSERT INTO packs VALUES (?,?,?,1) ON CONFLICT(id) DO UPDATE SET open=1", a.pubkey, S.decodePack(d).owner, now()); } this.st = null; return l.length; }
  /** Stops and liquidations. The program checks each one again: the keeper has no power of its own. */
  async guard() {
    const L = await this.live(); if (!L || !this.key) return; const me = this.key.publicKey, done = [], bad = [], act = async (what, i) => { const r = await this.relay(i); (r.error ? bad : done).push(r.error ? `${what}: ${r.code || r.error}` : what); return !r.error; };
    for (const [id, k] of L.packs) {
      if (k.slots.every((s) => s === 255)) continue; const R = M.risk(L.b, k, L.px, false); if (!R.ok) continue; const short = id.slice(0, 6);
      if (R.mm > 0n && R.eq < R.mm) { if (!(await this.hasUsdc())) continue; if (await act("liquidated " + short, S.I.liquidate(this.pid, L.b, { caller: me, pack: id, k }))) continue; }
      for (const r of k.runners) {
        if (r.state !== M.ACTIVE && r.state !== M.HALVED) continue; const e = M.runnerEq(L.b, k, r, L.px); if (e === null) continue; const hard = e <= M.stopAt(r.hwm, r.hard), soft = r.state === M.ACTIVE && e <= M.stopAt(r.hwm, r.soft), up = e > r.hwm + r.hwm / 50n;
        if (hard && r.pos.some((p, i) => p.size !== 0n && !L.px[k.slots[i]].ok)) continue; if (hard || soft || up) { const key = `hw:${id}:${r.id}`; if (up && !hard && !soft) { if (Date.now() - this.get(key, 0) < 600000) continue; this.set(key, Date.now()); } if ((await act(`${hard ? "closed" : soft ? "halved" : "raised"} ${short}/${r.id}`, S.I.enforce(this.pid, L.b, { caller: me, pack: id, k, runner: r.id }))) && hard) break; }
      }
    }
    if (done.length) { this.st = null; await this.index(); } if (bad.length) throw new Error(bad.join(", ").slice(0, 190)); return done.length ? done : undefined;
  }
  /** Marks older than 15 minutes in a market with open positions. */
  async marks() { const L = await this.live(); if (!L || !this.key) return; const old = L.b.markets.filter((m) => m.oi > 0n && L.now - m.markAt > 900 && L.px[m.id]).map((m) => m.id); if (!old.length) return; const r = await this.relay(S.I.poke(this.pid, L.b, { caller: this.key.publicKey, markets: old })); if (r.error) throw new Error(r.error); this.st = null; return old.length; }
  /** The keeper needs a USDC account to be paid for a liquidation. */
  async hasUsdc() { if (this.get("usdc")) return true; const me = this.key.publicKey; if (!(await this.c.account(S.ata(S.USDC, me)))) { const r = await this.relay(S.ataIx(me, S.USDC, me)); if (r.error) throw new Error("keeper USDC account: " + r.error); } this.set("usdc", true); return true; }
  health() { const jobs = {}; for (const j of ["index", "settle", "guard", "marks", "points", "traces", "pot", "ratio", "league"]) jobs[j] = { at: this.get("job:" + j, 0), error: this.get("jobError:" + j), result: this.get("jobResult:" + j) }; return { tick: this.get("tick", 0), error: this.get("error"), jobs, keeper: { address: this.key ? this.key.publicKey.toBase58() : null, today: (this.rows("SELECT n FROM spend ORDER BY day DESC LIMIT 1")[0] || { n: 0 }).n }, packs: this.sql.exec("SELECT COUNT(*) AS n FROM packs WHERE open=1").one().n, waiting: this.sql.exec("SELECT COUNT(*) AS n FROM todo").one().n }; }
}
export const sha = async (d) => new Uint8Array(await crypto.subtle.digest("SHA-256", d));
export const hex = (d) => Array.from(d, (x) => x.toString(16).padStart(2, "0")).join("");
const unhex = (s) => Uint8Array.from(s.match(/../g), (x) => parseInt(x, 16));

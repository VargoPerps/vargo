// Small JSON-RPC client. `send` can be a URL or a function (method, params) => result.
import { PublicKey } from "@solana/web3.js"; import bs58 from "bs58";
import * as S from "./sdk.js";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const CLOCK = "SysvarC1ock11111111111111111111111111111111";
export class RpcError extends Error { constructor(e) { super(e.message || "rpc error"); this.code = e.code; this.data = e.data; this.logs = e.data && e.data.logs; this.err = e.data && e.data.err; } }

export class Chain {
  constructor(send) { this.url = typeof send === "string" ? send : null; this.fn = typeof send === "function" ? send : null; }
  async call(method, params = []) {
    if (this.fn) { try { return await this.fn(method, params); } catch (e) { throw e.data || e.code ? new RpcError(e) : e; } }
    for (let i = 0; ; i++) {
      let r; try { r = await fetch(this.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }); } catch (e) { if (i > 3) throw new Error("rpc unreachable"); await sleep(400 * (i + 1)); continue; }
      if (r.status === 429 || r.status >= 500) { if (i > 14) throw new Error("rpc busy"); await sleep(Math.min(8000, 600 * (i + 1))); continue; }
      const j = await r.json(); if (j.error) { if (j.error.code === 429 && i < 15) { await sleep(Math.min(8000, 600 * (i + 1))); continue; } throw new RpcError(j.error); } return j.result;
    }
  }
  /** Account data as bytes, in order. null when an account does not exist. */
  async accounts(keys, commitment = "confirmed") {
    const out = []; for (let i = 0; i < keys.length; i += 100) out.push(...(await this.call("getMultipleAccounts", [keys.slice(i, i + 100).map(String), { encoding: "base64", commitment }])).value);
    return out.map((a) => (a ? { data: S.unb64(a.data[0]), owner: a.owner, lamports: a.lamports } : null));
  }
  async account(key, c) { return (await this.accounts([key], c))[0]; }
  async balance(key) { const r = await this.call("getBalance", [String(key), { commitment: "confirmed" }]); return r.value; }
  async rent(n) { return this.call("getMinimumBalanceForRentExemption", [n]); }
  async blockhash() { return (await this.call("getLatestBlockhash", [{ commitment: "confirmed" }])).value; }
  /** The book and the prices of every market, read in one call at one moment. `more`: other accounts to read with them. */
  async state(pid, keys, more = []) {
    const A = S.addrs(pid); if (!keys) { const b = await this.account(A.book); if (!b) return null; const x = S.decodeBook(b.data); keys = { pools: x.markets.map((m) => m.pool), list: [A.book, A.vault, A.pot, CLOCK, ...x.markets.flatMap((m) => [m.pool, m.obs])] }; }
    const r = await this.accounts([...keys.list, ...more]); if (!r[0]) return null;
    const b = S.decodeBook(r[0].data); if (b.markets.length !== keys.pools.length || b.markets.some((m, i) => m.pool !== keys.pools[i])) return this.state(pid, null, more);
    const now = Number(new DataView(r[3].data.buffer, r[3].data.byteOffset).getBigInt64(32, true)), px = {};
    b.markets = b.markets.map((m, i) => { const [p, o] = [r[4 + 2 * i], r[5 + 2 * i]]; px[m.id] = p && o ? S.readPrice(m, p.data, o.data, now) : null; return S.M.accrued(m, now); });
    return { b, px, now, held: S.tokenAmount(r[1].data), pot: S.tokenAmount(r[2].data), keys, more: r.slice(keys.list.length) };
  }
  /** Sends signed bytes and waits for the confirmation. Throws { code, message } when it fails. */
  async sendRaw(bytes, { ms = 60000, skip = false } = {}) {
    const b = S.b64(bytes), opt = [b, { encoding: "base64", skipPreflight: skip, preflightCommitment: "confirmed", maxRetries: 3 }];
    let sig; try { sig = await this.call("sendTransaction", opt); } catch (e) { throw fail(e.err || e.message, e.logs); }
    for (const end = Date.now() + ms, t0 = Date.now(); Date.now() < end; await sleep(this.fn ? 0 : 700)) {
      const s = (await this.call("getSignatureStatuses", [[sig]])).value[0];
      if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) { if (s.err) { let logs; try { logs = (await this.call("getTransaction", [sig, { maxSupportedTransactionVersion: 0, commitment: "confirmed" }]))?.meta?.logMessages; } catch {} throw fail(s.err, logs, sig); } return sig; }
      if (!this.fn && (Date.now() - t0) % 5000 < 700) this.call("sendTransaction", [b, { ...opt[1], skipPreflight: true }]).catch(() => {});
    }
    throw Object.assign(new Error("not confirmed in time: " + sig), { code: "Timeout", sig });
  }
  async send(ixs, signers, { table, units = 400000, microLamports = 20000, ...o } = {}) {
    const { blockhash } = await this.blockhash(), tx = S.buildTx({ payer: signers[0].publicKey, blockhash, ixs: [].concat(ixs), table, units, microLamports }); tx.sign(signers); return this.sendRaw(tx.serialize(), o);
  }
  async table(key) { const a = await this.account(key); if (!a) return null; const n = (a.data.length - 56) / 32; return S.tableFrom(key, Array.from({ length: n }, (_, i) => new PublicKey(a.data.subarray(56 + 32 * i, 88 + 32 * i)))); }
}
export function fail(err, logs, sig) { const x = S.explain(err, logs); return Object.assign(new Error(x.message), { code: x.code, logs, sig }); }
export { bs58 };

// Local chain + real Worker (wrangler dev). Returns everything a test needs.
import fs from "node:fs"; import { spawn } from "node:child_process"; import nacl from "tweetnacl"; import bs58 from "bs58";
import { Sim, Keypair } from "./sim.mjs"; import * as S from "../shared/sdk.js"; import { Chain } from "../shared/rpc.js"; import * as core from "../scripts/core.mjs"; import { register } from "../scripts/register.mjs";
export const PX = { SOL: 58.8, NVDA: 140.5, TSLA: 385, SPY: 743.4, QQQ: 679.1, CRCL: 44.9 };
export async function stack({ port = 8790, rpcPort = 8899, back = 5000, deploy = true, clock = false } = {}) {
  const s = new Sim(), owner = s.wallet(20, 100000), keeper = s.wallet(1, 0), program = Keypair.generate(), st = {}, so = fs.readFileSync(new URL("../engine.so", import.meta.url)); for (const m of S.MARKETS) s.addPool(m, PX[m.symbol]); s.real = clock;
  const rpc = await s.serve(rpcPort), beat = clock ? setInterval(() => { const d = Math.floor(Date.now() / 1000) - s.now; if (d > 0) s.tick(d, 2 * d, true); }, 250) : null;
  const root = new URL("..", import.meta.url).pathname; fs.rmSync(root + ".wrangler/test", { recursive: true, force: true }); fs.writeFileSync(root + ".test.toml", fs.readFileSync(root + "wrangler.toml", "utf8").replace("REPLACE_KV_ID", "test"));
  fs.writeFileSync(root + ".dev.vars", `SOL_RPC=http://127.0.0.1:${rpcPort}\nKEEPER_KEY=${JSON.stringify([...keeper.secretKey])}\nLOCAL=1\n`);
  const env = { ...process.env, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" }; for (const k of ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"]) delete env[k];
  const w = spawn("npx", ["wrangler", "dev", "-c", ".test.toml", "--port", String(port), "--ip", "127.0.0.1", "--persist-to", ".wrangler/test", "--log-level", "error"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"], detached: true }); let log = ""; w.stdout.on("data", (d) => (log += d)); w.stderr.on("data", (d) => (log += d));
  const url = `http://127.0.0.1:${port}`, sleep = (x) => new Promise((r) => setTimeout(r, x)); for (let i = 0; ; i++) { try { if ((await fetch(url + "/api/config")).ok) break; } catch {} if (i > 60) throw new Error("worker did not start\n" + log); await sleep(500); }
  const c = new Chain(`http://127.0.0.1:${rpcPort}`), api = new S.VargoClient(url), T = { s, owner, keeper, c, api, url, program, st, sleep, log: () => log, stop() { try { process.kill(-w.pid); } catch {} rpc.close(); clearInterval(beat); fs.rmSync(root + ".dev.vars", { force: true }); fs.rmSync(root + ".test.toml", { force: true }); } };
  try { if (deploy) { T.pid = await core.deployProgram({ c, so, payer: owner, program, st, save() {}, log() {} }); await core.setup({ c, pid: T.pid, owner, keeper: keeper.publicKey, markets: S.MARKETS, st, save() {}, log() {} }); await register(url, owner, String(T.pid), st.table); if (back) await new S.VargoOwner({ url, keypair: owner }).lpIn(back); } } catch (e) { T.stop(); throw e; }
  return T;
}

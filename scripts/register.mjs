// Tells the site which program is ours. Signed by the owner of the book, checked on chain by the Worker.
import nacl from "tweetnacl"; import bs58 from "bs58";
export async function register(site, owner, program, table) {
  const message = new TextEncoder().encode(`VARGO config\nprogram ${program}\ntable ${table}`), body = JSON.stringify({ program, table, signature: bs58.encode(nacl.sign.detached(message, owner.secretKey)) });
  for (let i = 0; ; i++) { const r = await fetch(site + "/api/config", { method: "POST", headers: { "content-type": "application/json" }, body }).catch(() => null), j = r ? await r.json().catch(() => ({})) : {}; if (r && r.ok) return j; if ((r && r.status >= 400 && r.status < 500) || i > 10) throw new Error("config: " + (j.error || (r && r.status))); await new Promise((x) => setTimeout(x, 3000)); }
}

// Merkle tree over hex leaves, sorted pairs: a parent is sha256(smaller, larger). An odd node goes up unchanged.
const bytes = (h) => Uint8Array.from(h.match(/../g), (x) => parseInt(x, 16)), hex = (d) => Array.from(d, (x) => x.toString(16).padStart(2, "0")).join("");
export async function pair(a, b) { const [x, y] = a < b ? [a, b] : [b, a], d = new Uint8Array(64); d.set(bytes(x)); d.set(bytes(y), 32); return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", d))); }
export async function merkle(leaves, leaf) {
  let l = [...leaves].sort(), i = leaf ? l.indexOf(leaf) : -1; const proof = [];
  while (l.length > 1) { const up = []; for (let k = 0; k < l.length; k += 2) { if (k + 1 < l.length) { if (k === i || k + 1 === i) proof.push(l[k === i ? k + 1 : k]); up.push(await pair(l[k], l[k + 1])); } else up.push(l[k]); } i = i < 0 ? -1 : i >> 1; l = up; }
  return { root: l[0], proof };
}
export async function verify(leaf, proof, root) { let h = leaf; for (const p of proof) h = await pair(h, p); return h === root; }

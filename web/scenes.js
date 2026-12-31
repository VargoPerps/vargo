// The pictures of the page: one stone, everywhere. It turns with the rounds, weighs the margin, rolls down with a loss, fills with the vault.
import { Print, RM, clamp } from "./print.js";
const $ = (i) => document.getElementById(i), F = (px) => `700 ${px}px Stone, Georgia, serif`, TAU = Math.PI * 2, PHI = Math.PI / 10;
export const clock = { off: 0, now() { return Date.now() / 1000 + this.off; } };
export const loss = { v: 0, a: 1, r: 1 }, flips = new Array(16).fill(false), wait = { list: [] }, fill = { v: 0, a: 0 };
const img = (k) => { const i = $("i-" + k); return i.complete && i.naturalWidth ? i : null; };
export const ready = () => Promise.all(["man", "stone", "edge", "ground", "carver", "logo"].map((k) => $("i-" + k).decode().catch(() => {})));
const T0 = Math.floor(Date.now() / 25000) * 25;
/** Turns since the page opened. A fifth of a turn a round, with a little more force at each push. A notch meets the ground when a round closes. */
const turns = (T) => (T - T0 + 0.28 * (2.5 / TAU) * Math.sin((TAU * T) / 2.5)) / 25;
const centre = (g, s, x, y, w, h) => { g.font = F(100); const m = g.measureText(s), W = m.actualBoundingBoxLeft + m.actualBoundingBoxRight, H = m.actualBoundingBoxAscent + m.actualBoundingBoxDescent, k = Math.min(w / W, h / H); g.font = F(100 * k); g.fillText(s, x - (W * k) / 2 + m.actualBoundingBoxLeft * k, y + ((m.actualBoundingBoxAscent - m.actualBoundingBoxDescent) * k) / 2); };
const wipe = (p) => { const g = p.pg; g.setTransform(1, 0, 0, 1, 0, 0); g.globalAlpha = 1; g.globalCompositeOperation = "source-over"; g.fillStyle = "#000"; g.fillRect(0, 0, p.w, p.h); g.imageSmoothingQuality = "high"; return g; };
const oval = (g, x, y, a, b) => { g.beginPath(); g.ellipse(x, y, Math.max(0.1, a), Math.max(0.1, b), 0, 0, TAU); };

/** The millstone. sq squeezes the face, th shows its edge on the left, hole is its share of the radius. */
function stone(g, x, y, r, ang, { sq = 1, th = 0, hole = 0.25, light = 1, shade = 0.62 } = {}) {
  const a = r * sq, s = img("stone"), e = img("edge"); if (!s) return;
  if (th > 0 && e) {
    g.save(); g.beginPath(); g.ellipse(x - th, y, a, r, 0, Math.PI / 2, Math.PI * 1.5); g.ellipse(x, y, a, r, 0, Math.PI * 1.5, Math.PI / 2, true); g.closePath(); g.clip();
    const L = r * 2, o = (((ang * r) % L) + L) % L; for (let k = -1; k < 2; k++) g.drawImage(e, x - th - a, y - r - o + k * L, th + a, L); const d = g.createLinearGradient(0, y - r, 0, y + r); d.addColorStop(0, "rgba(0,0,0,.1)"); d.addColorStop(0.45, "rgba(0,0,0,.42)"); d.addColorStop(1, "rgba(0,0,0,.86)"); g.fillStyle = d; g.fillRect(x - th - a, y - r, th + a, L); g.restore();
    g.fillStyle = "#000"; oval(g, x - 1.5, y, a, r); g.fill();
  }
  g.save(); g.globalAlpha = light; g.translate(x, y); g.scale(sq, 1); g.rotate(ang); g.drawImage(s, -r, -r, r * 2, r * 2); g.restore();
  if (shade) { g.save(); oval(g, x, y, a, r); g.clip(); const d = g.createLinearGradient(x - a * 0.7, y - r * 0.8, x + a * 0.6, y + r); d.addColorStop(0, "rgba(255,255,255,.2)"); d.addColorStop(0.4, "rgba(0,0,0,0)"); d.addColorStop(1, `rgba(0,0,0,${shade})`); g.fillStyle = d; g.fillRect(x - a, y - r, a * 2, r * 2); g.restore(); }
  if (hole) { g.fillStyle = "#000"; oval(g, x, y, a * hole, r * hole); g.fill(); if (r > 40) { g.save(); oval(g, x, y, a * hole, r * hole); g.clip(); g.strokeStyle = "#b4b4b4"; g.lineWidth = Math.max(1.6, r * 0.032); oval(g, x - r * 0.03, y - r * 0.02, a * hole, r * hole); g.stroke(); g.restore(); } }
}
function ground(g, x, y, u, w, off) { const i = img("ground"); if (!i) return; const a = 445 * u, b = 119 * u; for (let k = x - (((off % a) + a) % a); k < w; k += a) g.drawImage(i, k, y, a + 0.6, b); }
const read = (p) => p.pg.getImageData(0, 0, p.w, p.h).data;

/** The hero. He pushes, the stone rolls, the round closes. */
function walk(p) {
  const m = img("man"); if (!m || !img("stone")) return false; const g = wipe(p), { w, h, t } = p, T = RM ? T0 + 1.2 : clock.now(), wide = p.box.classList.contains("full") && innerWidth > 1020;
  const u = wide ? Math.min((h * 0.63) / 440, (w * 0.63) / 905) : Math.min((h * 0.8) / 520, w / 760), R = 262 * u, sq = 0.89, th = 26 * u, band = wide ? Math.max(94 * u, h * 0.125) : 96 * u, gy = h - band, right = wide ? w * 0.985 : Math.max(w * 0.99, 905 * u - 24 * u), cx = right - R * sq, cy = gy - R + 16 * u, hx = cx - th - R * sq + 9 * u, ox = hx - 1602 * u, oy = gy - 636 * u, n = turns(T), ang = n * TAU + PHI, dist = n * TAU * R;
  stone(g, cx, cy, R, ang, { sq, th }); const f = Math.floor((((T % 2.5) + 2.5) % 2.5) * 4) % 10; g.drawImage(m, (f % 5) * 260 + 0.5, Math.floor(f / 5) * 225 + 0.5, 259, 224, ox + 1130 * u, oy + 210 * u, 520 * u, 450 * u); ground(g, 0, gy - 46 * u, u, w, dist);
  const d = read(p), left = T % 5, say = String(5 - Math.floor(left)), dig = p.words("dig", say + w + "x" + h, (c) => centre(c, say, cx - R * 0.012, cy, R * 0.3, R * 0.33)), flash = left < 0.5 && !RM ? 60 * (1 - left / 0.5) : 0, y1 = gy + 34 * u, y2 = h - 3;
  for (let j = 0, q = 0; j < h; j++) { const up = j > y1 ? clamp((j - y1) / (y2 - y1), 0, 1) * 262 : 0; for (let i = 0; i < w; i++, q++) { const v = d[q * 4]; t[q] = dig[q] ? 400 : v * 1.12 + (flash && v > 60 && i > cx - R && j < gy ? flash : 0) + up; } }
}

/** The balance. Longs on one arm, shorts on the other: what tips the beam is what the margin pays for. */
const at = [], arm = { a: 0, still: false, id: "" };
export function balance(p) {
  if (!img("stone")) return false; const { w, h, t } = p, small = innerWidth <= 700, C = small ? 6 : 8, half = w * (small ? 0.475 : 0.43), gap = small ? 5 : 11, r = (half - gap) / (C * 2.06), base = h * (small ? 0.68 : 0.7), rows = [], id = w + "x" + h; for (let c = C, y = 0; c > 0; c--, y++) for (let i = 0; i < c; i++) rows.push([gap + r + y * r * 1.03 + i * r * 2.06, r * (1 + y * 1.78)]);
  let l = 0, s = 0, moving = id !== arm.id; for (let i = 0; i < 16; i++) { const f = flips[i], [x, y] = rows[f ? s++ : l++], X = f ? x : -x; let o = at[i]; if (!o || moving || RM) { const spin = o ? o.spin : i * 1.7; o = at[i] = { x: X, y, X, Y: y, k: 1, spin }; moving = true; } if (o.X !== X || o.Y !== y) { o.fx = o.x; o.fy = o.y; o.X = X; o.Y = y; o.k = 0; } if (o.k < 1) { o.k = Math.min(1, o.k + 0.085); const e = o.k * o.k * (3 - 2 * o.k), px = o.x; o.x = o.fx + (o.X - o.fx) * e; o.y = o.fy + (o.Y - o.fy) * e + Math.sin(Math.PI * e) * Math.min(h * 0.2, Math.abs(o.X - o.fx) * 0.3); o.spin += (o.x - px) / r; moving = true; } }
  const most = Math.min(0.15, Math.asin(clamp((h - base - 8) / half, 0, 1))), go = ((s - l) / 16) * most; if (arm.id !== id || RM) arm.a = go; else arm.a += (go - arm.a) * 0.13; if (Math.abs(go - arm.a) > 0.0006) moving = true; else arm.a = go; arm.id = id; if (!moving && arm.still) return false; arm.still = !moving;
  const g = wipe(p), cx = w / 2, R = small ? w * 0.27 : w * 0.155, ca = Math.cos(arm.a), sa = Math.sin(arm.a), bh = Math.max(3, h * 0.022), kids = $("rg").children; stone(g, cx, base + bh + R, R, arm.a * 3 + 0.4, { hole: 0.25, shade: 0.35 });
  g.save(); g.translate(cx, base + bh); g.rotate(arm.a); g.fillStyle = "#000"; g.fillRect(-half - 3, -bh - 1.5, half * 2 + 6, bh + 3); g.fillStyle = "#fff"; g.fillRect(-half - 2, -bh, half * 2 + 4, bh); for (const o of at) { if (r < 10) { g.fillStyle = "#ddd"; oval(g, o.x, -bh - o.y, r * 0.93, r * 0.93); g.fill(); g.fillStyle = "#000"; oval(g, o.x, -bh - o.y, r * 0.32, r * 0.32); g.fill(); } else stone(g, o.x, -bh - o.y, r * 0.985, o.spin, { hole: 0.24, shade: 0.3 }); } g.restore();
  const d = read(p); for (let q = 0, n = w * h; q < n; q++) t[q] = 255 - d[q * 4] * 1.42; for (let i = 0; i < 16; i++) { const o = at[i], z = o.y + bh, x = cx + o.x * ca + z * sa, y = base + bh + o.x * sa - z * ca, b = kids[i]; if (b) { b.style.width = b.style.height = r * 2 * p.cell + "px"; b.style.transform = `translate(${(x - r) * p.cell}px,${(y - r) * p.cell}px)`; } }
}

/** The loss. The stone rolls down with the slider, is cut at the first line and held by the wall at the second. */
export function slope(p) {
  if (!img("stone")) return false; const { w, h, t } = p, L = loss.v, key = w + "x" + h; if (p.at !== key) { p.at = key; const a = p.box.getBoundingClientRect(), b = $("ls").getBoundingClientRect(); p.from = (b.left - a.left + 14) / p.cell; p.run = (b.width - 28) / p.cell; loss.x = undefined; }
  const small = innerWidth <= 700, ga = L >= 10 ? 0.2 : L >= 5 ? 0.62 : 1, gr = L >= 5 ? 0.6 : 1, X = (v) => p.from + (p.run * v) / 12, R0 = Math.min(h * 0.27, w * 0.16), wx = X(10) + R0 * 0.6, line = (x) => h * 0.5 + (x / w) * h * 0.24, tx = X(Math.min(L, 10)); let moving = loss.x === undefined; if (loss.x === undefined || RM) { loss.x = tx; loss.a = ga; loss.r = gr; } const o = loss; for (const [k, v, e] of [["x", tx, 0.3], ["a", ga, 0.22], ["r", gr, 0.22]]) { o[k] += (v - o[k]) * e; if (Math.abs(v - o[k]) > (k === "x" ? 0.15 : 0.004)) moving = true; else o[k] = v; }
  const was = p.was === key + L + o.x + o.a + o.r; p.was = key + L + o.x + o.a + o.r; if (!moving && was && !p.lamp) return false;
  const g = wipe(p), r = R0 * o.r, tilt = Math.atan2(h * 0.24, w), sx = X(5), u = (small ? 0.42 : 0.6) * (h / 150); g.save(); stone(g, o.x + Math.sin(tilt) * r, line(o.x) - r * Math.cos(tilt) + 1, r, (o.x - p.from) / r + 0.5, { hole: 0.25, shade: 0.5 }); g.restore(); const s = read(p), cut = new Float32Array(w * h); for (let q = 0; q < cut.length; q++) cut[q] = s[q * 4] * o.a; wipe(p);
  g.save(); g.transform(1, (h * 0.24) / w, 0, 1, 0, 0); ground(g, 0, h * 0.5 - 42 * u, u, w, 0); g.restore(); const e = img("edge"), wy = line(wx) - h * 0.44; g.fillStyle = "#000"; g.fillRect(wx - 2, wy - 2, R0 * 0.36 + 4, h * 0.5); if (e) { g.drawImage(e, wx, wy, R0 * 0.36, h * 0.52); g.fillStyle = "rgba(0,0,0,.2)"; g.fillRect(wx + R0 * 0.2, wy, R0 * 0.16, h * 0.52); } const d = read(p);
  for (let j = 0, q = 0; j < h; j++) for (let i = 0; i < w; i++, q++) { const y = line(i), deep = clamp((j - y - h * 0.04) / (h * 0.36), 0, 1), end = clamp((h - 1 - j) / (h * 0.16), 0, 1), v = d[q * 4]; t[q] = j > y + 2 ? v * (1 - deep) * end * 1.1 : Math.max(cut[q], v * 1.12); if (Math.abs(i - sx) < 1 && j < y - 1 && j > h * 0.06 && (j & 3) < 2) t[q] = 400; }
}

/** The round. Both sides pour in, five fifths fill in five seconds, one price comes out. */
export function mill(p) {
  const s = img("stone"); if (!s) return false; const { w, h, t } = p, T = RM ? T0 + 3.2 : clock.now(), ph = T % 5, cx = w / 2, cy = h / 2, R = Math.min(h * 0.46, w * 0.2), g = wipe(p), n = Math.floor(ph), part = ph - n, base = -Math.PI / 2;
  g.save(); g.translate(cx, cy); g.rotate(base); g.drawImage(s, -R, -R, R * 2, R * 2); g.restore(); const d = read(p), say = String(5 - n), dig = p.words("m", say + w + "x" + h, (c) => centre(c, say, cx, cy, R * 0.34, R * 0.36)), id = "w" + w + "x" + h, z = Math.min(h * 0.2, w * 0.085), txt = p.words("bs", id, (c) => { c.font = F(z); c.textBaseline = "middle"; c.fillText("Buy", w * 0.05, cy + z * 0.06); c.textAlign = "right"; c.fillText("Sell", w * 0.95, cy + z * 0.06); }), rim = p.grow("bsr", id, txt, 3), pull = RM ? 0 : (T * 13) % 4096, clean = ph < 0.35 && !RM ? 1 - ph / 0.35 : 0;
  for (let j = 0, q = 0; j < h; j++) for (let i = 0; i < w; i++, q++) {
    const X = i + 0.5 - cx, Y = j + 0.5 - cy, r = Math.sqrt(X * X + Y * Y); let v;
    if (r < R + 3) { if (r < R * 0.26) v = dig[q] ? 255 : 0; else if (r > R) v = 0; else { let a = (Math.atan2(Y, X) - base) / TAU; a -= Math.floor(a); const k = a * 5, i5 = Math.floor(k), on = i5 < n || (i5 === n && k - i5 < part) ? 1 : 0.3; v = d[q * 4] * 1.45 * Math.max(on, clean); } }
    else { const x = Math.abs(X), f = clamp((x - R * 0.9) / (w * 0.5 - R * 0.9), 0, 1), half = h * (0.07 + 0.4 * f * f), y = Math.abs(Y) / half; if (y < 1) { const c = Math.floor((x + pull) / 2), l = Math.floor((Y / half) * 11), k = Math.sin(c * 12.9898 + l * 78.233) * 43758.5453, z1 = k - Math.floor(k); v = z1 < 0.2 + 0.42 * (1 - f) ? 235 * (1 - y * y * 0.65) : 0; } else v = 0; if (rim[q]) v = 0; if (txt[q]) v = 255; }
    t[q] = 255 - v;
  }
}

/** The vault. The stone is full of dots up to the share of its limit that is deposited. */
export function store(p) {
  if (!img("stone")) return false; const { w, h, t } = p, T = RM ? T0 : clock.now(), R = Math.min(w, h) * 0.485, cx = w / 2, cy = h / 2, g = wipe(p); fill.a += (fill.v - fill.a) * (RM ? 1 : 0.12); stone(g, cx, cy, R, turns(T) * TAU + PHI, { shade: 0.35 }); const d = read(p), top = cy + R - 2 * R * fill.a;
  for (let j = 0, q = 0; j < h; j++) for (let i = 0; i < w; i++, q++) { const r = Math.hypot(i + 0.5 - cx, j + 0.5 - cy) / R, v = d[q * 4]; t[q] = j >= top && fill.a > 0.001 ? v * 1.35 : r > 0.93 ? v * 1.2 : v * 0.34; }
}

/** The burn. One fifth of the stone comes off. */
export function slice(p) {
  const s = img("stone"); if (!s) return false; const { w, h, t } = p, R = Math.min(w, h) * 0.43, cx = w * 0.46, cy = h * 0.54, g = wipe(p); for (let k = 0; k < 2; k++) { const a = -Math.PI / 2 + 0.12, b = a + TAU / 5, m = (a + b) / 2, o = k ? R * 0.2 : 0; g.save(); g.translate(cx + Math.cos(m) * o, cy + Math.sin(m) * o); g.beginPath(); g.moveTo(0, 0); if (k) g.arc(0, 0, R * 1.1, a, b); else g.arc(0, 0, R * 1.1, b, a + TAU); g.closePath(); g.clip(); g.rotate(-Math.PI / 2 + 0.12); g.drawImage(s, -R, -R, R * 2, R * 2); g.fillStyle = "#000"; g.beginPath(); g.arc(0, 0, R * 0.25, 0, TAU); g.fill(); g.restore(); } const d = read(p); for (let q = 0; q < w * h; q++) { const v = d[q * 4]; t[q] = v < 40 ? 400 : 255 - v * 1.45; }
}

function end(p) {
  const c = img("carver"), l = img("logo"); if (!c || !l) return false; const { w, h, t } = p, sz = Math.min(h, w * 1.02), x0 = w - sz, y0 = h - sz, d = p.pic([c, 1, 364, 364], 0, x0, y0, sz, sz), id = "e" + w + h, wide = x0 > w * 0.3;
  const logo = p.words("logo", id, (g) => { const z = ((212 / 364) * sz * 512) / 470; g.drawImage(l, x0 + (185 / 364) * sz - z / 2, y0 + (242 / 364) * sz - z / 2, z, z); }), rim = p.grow("logor", id, logo, 3);
  for (let j = 0, q = 0; j < h; j++) for (let i = 0; i < w; i++, q++) t[q] = logo[q] ? 400 : rim[q] ? -400 : i >= x0 && j >= y0 ? d[q * 4] * 1.02 : 0; p.box.classList.toggle("wide", wide); p.box.style.setProperty("--l", x0 * p.cell + "px");
}

/** Points of a market as a printed relief. */
export function relief(p) {
  const { w, h, t } = p, pts = p.points || []; if (pts.length < 3) return false; const v = pts.map((x) => x[1]), lo = Math.min(...v), hi = Math.max(...v), t0 = pts[0][0], t1 = pts[pts.length - 1][0]; let n = 0;
  const at = (i) => { const T = t0 + ((t1 - t0) * i) / (w - 1); while (n < pts.length - 2 && pts[n + 1][0] < T) n++; const a = pts[n], b = pts[n + 1], u = clamp((T - a[0]) / (b[0] - a[0] || 1), 0, 1); return a[1] + (b[1] - a[1]) * u; }; let prev = null;
  t.fill(0); for (let i = 0; i < w; i++) { const y = Math.round(h * 0.88 - ((at(i) - lo) / (hi - lo || 1)) * h * 0.74); for (let j = y; j < h; j++) t[j * w + i] = 190 * (1 - (j - y) / (h * 0.85)); const a = prev === null ? y : Math.min(prev, y), b = prev === null ? y : Math.max(prev, y); for (let j = a; j <= b + 1; j++) if (j < h) t[j * w + i] = 255; prev = y; }
}

/** The portrait of a seat: full, half printed or gone. */
const thumbs = {}; export function thumb(state) {
  if (thumbs[state]) return thumbs[state]; const m = img("man"); if (!m) return ""; const c = document.createElement("canvas"); c.width = 64; c.height = 48; const g = c.getContext("2d", { willReadFrequently: true }); g.imageSmoothingQuality = "high"; g.fillStyle = "#000"; g.fillRect(0, 0, 64, 48); g.drawImage(m, 148, 0, 92, 69, 0, 1, 64, 48); const d = g.getImageData(0, 0, 64, 48), a = state === "active" ? 1.2 : state === "halved" ? 0.6 : 0.2, B = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
  for (let q = 0; q < 64 * 48; q++) { const x = q % 64, y = (q / 64) | 0, on = d.data[q * 4] * a > (B[((y & 3) << 2) + (x & 3)] + 0.5) * 16; d.data.set(on ? [255, 255, 255, 255] : [30, 42, 214, 255], q * 4); } g.putImageData(d, 0, 0); return (thumbs[state] = c.toDataURL());
}

export const prints = {};
export function hang() {
  const c = innerWidth <= 700 ? 2 : 3; prints.walk = new Print($("sky").firstElementChild, walk, { fps: 12, lamp: true, cell: c }); prints.grid = new Print($("rc"), balance, { fps: 24, cell: c }); prints.rein = new Print($("rein"), slope, { fps: 24, cell: c }); prints.cross = new Print($("cross"), mill, { fps: 12, cell: c }); prints.store = new Print($("store").firstElementChild, store, { fps: 6, cell: c }); prints.slice = new Print($("slice").firstElementChild, slice, { fps: 0, cell: c }); prints.end = new Print($("end").firstElementChild, end, { fps: 0, lamp: true, cell: c });
}

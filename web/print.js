// The press: every picture on the page is a grey tone turned into two inks, blue and white, dot by dot, in the browser.
const B = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((v) => (v + 0.5) * 16), WHITE = 0xffffffff, BLUE = 0xffd62a1e;
export const RM = matchMedia("(prefers-reduced-motion:reduce)").matches;
export const cellSize = () => (innerWidth < 700 ? 3 : 4), clamp = (x, a, b) => Math.max(a, Math.min(b, x)), ease = (x) => 1 - (1 - clamp(x, 0, 1)) ** 3;
const prints = [];
const seen = new IntersectionObserver((l) => { for (const e of l) { const p = prints.find((q) => q.box === e.target); if (p) { p.on = e.isIntersecting; if (p.on) p.draw(); } } }, { rootMargin: "80px" });
export class Print {
  /** paint(p, seconds) fills p.t with tones from 0 (blue) to 255 (white). fps 0 draws only when asked. */
  constructor(canvas, paint, { fps = 12, cell, lamp = false } = {}) {
    this.c = canvas; this.box = canvas.parentElement; this.paint = paint; this.fps = RM ? 0 : fps; this.fix = cell; this.last = 0; this.on = false; this.lamp = null; prints.push(this); seen.observe(this.box);
    if (lamp && matchMedia("(hover:hover)").matches) { this.box.addEventListener("pointermove", (e) => { const r = this.box.getBoundingClientRect(); this.lamp = [(e.clientX - r.left) / this.cell, (e.clientY - r.top) / this.cell]; if (!this.fps) this.draw(); }); this.box.addEventListener("pointerleave", () => { this.lamp = null; if (!this.fps) this.draw(); }); }
  }
  fit() {
    const cell = this.fix || cellSize(), r = this.box.getBoundingClientRect(), w = Math.ceil(r.width / cell), h = Math.ceil(r.height / cell); if (!w || !h) return false;
    if (w !== this.w || h !== this.h || cell !== this.cell) { Object.assign(this, { w, h, cell }); this.c.width = w; this.c.height = h; this.c.style.width = w * cell + "px"; this.c.style.height = h * cell + "px"; this.g = this.c.getContext("2d"); this.img = this.g.createImageData(w, h); this.px = new Uint32Array(this.img.data.buffer); this.t = new Float32Array(w * h); this.pad = document.createElement("canvas"); this.pad.width = w; this.pad.height = h; this.pg = this.pad.getContext("2d", { willReadFrequently: true }); this.keep = {}; }
    return true;
  }
  draw(now = performance.now()) {
    if (!this.fit() || this.paint(this, now / 1000) === false) return; const { w, h, t, px } = this;
    if (this.lamp) { const [x, y] = this.lamp, R = 34; for (let j = Math.max(0, y - R) | 0; j < Math.min(h, y + R); j++) for (let i = Math.max(0, x - R) | 0; i < Math.min(w, x + R); i++) { const d = ((i - x) ** 2 + (j - y) ** 2) / (R * R); if (d < 1 && t[j * w + i] > 14) t[j * w + i] += 74 * (1 - d) ** 2; } }
    for (let j = 0, k = 0; j < h; j++) { const b = (j & 3) << 2; for (let i = 0; i < w; i++, k++) px[k] = t[k] > B[b + (i & 3)] ? WHITE : BLUE; }
    this.g.putImageData(this.img, 0, 0);
  }
  /** One picture of a sheet, scaled into the print. Returns its red channel, 4 bytes a dot. */
  pic(sheet, i, dx, dy, dw, dh, flip) {
    const { pg, w, h } = this, [img, cols, fw, fh] = sheet; pg.globalCompositeOperation = "copy"; pg.imageSmoothingQuality = "high"; if (flip) { pg.setTransform(-1, 0, 0, 1, 2 * dx + dw, 0); } pg.drawImage(img, (i % cols) * fw + 0.5, Math.floor(i / cols) * fh + 0.5, fw - 1, fh - 1, dx, dy, dw, dh); pg.setTransform(1, 0, 0, 1, 0, 0); pg.globalCompositeOperation = "source-over"; return pg.getImageData(0, 0, w, h).data;
  }
  /** Lettering as a mask of dots. Kept until the size or the words change. */
  words(key, id, f) {
    const k = this.keep[key]; if (k && k.id === id) return k.m; const { w, h } = this, S = 3, c = document.createElement("canvas"); c.width = w * S; c.height = h * S; const g = c.getContext("2d"); g.scale(S, S); g.fillStyle = "#fff"; f(g, w, h); const d = g.getImageData(0, 0, w * S, h * S).data, m = new Uint8Array(w * h);
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) { let a = 0; for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) a += d[((j * S + y) * w * S + i * S + x) * 4 + 3]; m[j * w + i] = a > 255 * S * S * 0.42 ? 1 : 0; } this.keep[key] = { id, m }; return m;
  }
  /** A mask grown by r dots, to keep a blue line around the letters. */
  grow(key, id, m, r) { const k = this.keep[key]; if (k && k.id === id) return k.m; const { w, h } = this, o = new Uint8Array(w * h); for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) if (m[j * w + i]) for (let y = -r; y <= r; y++) for (let x = -r; x <= r; x++) if (x * x + y * y <= r * r + 1) { const a = i + x, b = j + y; if (a >= 0 && b >= 0 && a < w && b < h) o[b * w + a] = 1; } this.keep[key] = { id, m: o }; return o; }
}
function loop(now) { if (!document.hidden) for (const p of prints) if (p.on && p.fps && now - p.last >= 1000 / p.fps - 4) { p.last = now; p.draw(now); } requestAnimationFrame(loop); }
requestAnimationFrame(loop);
let rz; addEventListener("resize", () => { clearTimeout(rz); rz = setTimeout(() => prints.forEach((p) => p.on && p.draw()), 60); });
export const redraw = () => prints.forEach((p) => { p.keep = {}; p.w = 0; if (p.on) p.draw(); });
/** The strips between two sections: one ink fading into the other. */
export function fades() {
  const mk = (up) => { const c = document.createElement("canvas"); c.width = 4; c.height = 32; const g = c.getContext("2d"), d = g.createImageData(4, 32), p = new Uint32Array(d.data.buffer); for (let y = 0; y < 32; y++) for (let x = 0; x < 4; x++) { const v = ((y + 0.5) / 32) * 256; p[y * 4 + x] = (up ? v : 256 - v) > B[((y & 3) << 2) + x] ? WHITE : BLUE; } g.putImageData(d, 0, 0); return `url(${c.toDataURL()})`; };
  const a = mk(true), b = mk(false); document.querySelectorAll(".fade").forEach((e) => (e.style.backgroundImage = e.dataset.f === "bp" ? a : b));
}

import { api, desk, Bad } from "./api.js";
import { mcp } from "./mcp.js";
export { Desk } from "./desk.js";

const H = { "content-type": "application/json", "access-control-allow-origin": "*", "access-control-allow-headers": "*", "cache-control": "no-store" };
const json = (d, s = 200, h = {}) => new Response(JSON.stringify(d, (k, v) => (typeof v === "bigint" ? v.toString() : v)), { status: s, headers: { ...H, ...h } });

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...H, "access-control-allow-methods": "GET,POST" } });
    if (url.pathname === "/mcp") return mcp(req, env);
    if (url.pathname.startsWith("/api/")) {
      try { const r = await api(req, env, url); return r instanceof Response ? r : json(r); }
      catch (e) { if (e instanceof Bad) return json({ error: e.message, ...(e.code ? { code: e.code } : {}) }, e.status || 400); console.error(e.stack || e); return json({ error: "service unavailable, try again" }, 500); }
    }
    return env.ASSETS.fetch(req);
  },
  async scheduled(evt, env, ctx) { ctx.waitUntil(desk(env).poke()); },
};

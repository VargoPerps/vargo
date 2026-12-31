// Small MCP JSON-RPC core, used by the public server and by the agent's local one.
export const str = (description) => ({ type: "string", description });
/** tools: name -> [description, properties, required, handler] */
export function server(name, tools, instructions) {
  const list = Object.entries(tools).map(([n, [description, properties, required]]) => ({ name: n, description, inputSchema: { type: "object", properties, required } })), big = (k, v) => (typeof v === "bigint" ? v.toString() : v);
  return async function one(m, ctx) {
    const ok = (result) => ({ jsonrpc: "2.0", id: m.id, result }), err = (code, message) => ({ jsonrpc: "2.0", id: (m && m.id) ?? null, error: { code, message } });
    if (!m || m.jsonrpc !== "2.0" || typeof m.method !== "string") return err(-32600, "invalid request");
    if (m.id === undefined) return null;
    if (m.method === "initialize") return ok({ protocolVersion: (m.params && m.params.protocolVersion) || "2025-06-18", capabilities: { tools: {} }, serverInfo: { name, version: "1.0.0" }, instructions });
    if (m.method === "ping") return ok({});
    if (m.method === "tools/list") return ok({ tools: list });
    if (m.method !== "tools/call") return err(-32601, "method not found");
    const n = (m.params && m.params.name) || "", t = Object.hasOwn(tools, n) ? tools[n] : null; if (!t) return err(-32602, "unknown tool");
    const a = m.params.arguments || {}, miss = t[2].filter((k) => a[k] === undefined), say = (text, isError) => ok({ content: [{ type: "text", text }], ...(isError ? { isError } : {}) });
    if (miss.length) return say("missing: " + miss.join(", "), true);
    try { return say(JSON.stringify(await t[3](a, ctx), big)); } catch (e) { return say(e.status >= 500 ? "service unavailable, try again" : String(e.message || e).slice(0, 300), true); }
  };
}

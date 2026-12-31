// SDK for the site (public/js), agent package (public/mcp/vargo-mcp.tgz). About 1 s.
import { build } from "esbuild"; import { execSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync, readdirSync, cpSync } from "node:fs";
const conf = Object.fromEntries(readFileSync("project.conf", "utf8").split(/\r?\n/).filter((l) => l.includes("=")).map((l) => l.split("=").map((s) => s.trim())));
const site = existsSync(".site-url") ? readFileSync(".site-url", "utf8").trim() : conf.DOMAIN ? "https://" + conf.DOMAIN : "http://127.0.0.1:8787";
for (const d of ["public/js", "public/mcp", ".build/mcp"]) mkdirSync(d, { recursive: true });
writeFileSync(".build/buffer.js", 'export { Buffer } from "buffer/";\n');
const base = { bundle: true, format: "esm", target: "es2022", minify: true, legalComments: "none" }, web = { ...base, platform: "browser", inject: [".build/buffer.js"], define: { global: "globalThis", "process.env.NODE_ENV": '"production"' } };
if (existsSync("web/site.js")) await build({ ...web, format: "iife", entryPoints: ["web/site.js"], outfile: "public/js/site.js" });
await build({ ...web, entryPoints: ["shared/sdk.js"], outfile: "public/js/sdk.js" });
if (existsSync("web/index.html")) for (const d of ["public/img", "public/fonts"]) rmSync(d, { recursive: true, force: true });
if (existsSync("web/index.html")) cpSync("web", "public", { recursive: true, filter: (f) => !/\.js$/.test(f) });
const node = { ...base, platform: "node", target: "node18", banner: { js: "import { createRequire as __r } from 'node:module'; const require = __r(import.meta.url);" } };
await build({ ...node, entryPoints: ["mcp/server.mjs"], outfile: ".build/mcp/server.mjs" });
const j = readFileSync(".build/mcp/server.mjs", "utf8").replace(/^#!.*\n/, "").replaceAll("__URL__", site); writeFileSync(".build/mcp/server.mjs", "#!/usr/bin/env node\n" + j);
await build({ ...node, entryPoints: ["shared/sdk.js"], outfile: ".build/mcp/sdk.mjs" });
writeFileSync(".build/mcp/package.json", JSON.stringify({ name: "vargo-mcp", version: "1.0.0", type: "module", bin: { "vargo-mcp": "server.mjs" }, exports: "./sdk.mjs", files: ["server.mjs", "sdk.mjs"], license: "MIT", engines: { node: ">=18" } }));
for (const f of readdirSync("public/mcp")) rmSync("public/mcp/" + f);
execSync("npm pack --silent --pack-destination ../../public/mcp", { cwd: ".build/mcp" }); execSync("mv public/mcp/*.tgz public/mcp/vargo-mcp.tgz");
if (existsSync("web/index.html")) {
// One self-contained page that opens from disk.
let html = readFileSync("public/index.html", "utf8"); if (site.startsWith("https://")) { html = html.replace('content="/img/og.jpg"', `content="${site}/img/og.jpg"`); writeFileSync("public/index.html", html); }
const live = existsSync(".site-url") || conf.DOMAIN ? site : "", type = { woff2: "font/woff2", jpg: "image/jpeg", png: "image/png", webp: "image/webp" }, data = (f) => `data:${type[f.split(".").pop()]};base64,` + readFileSync("public" + f).toString("base64");
mkdirSync("dist", { recursive: true });
writeFileSync("dist/index.html", html.replace(/<link rel="preload"[^>]*>\n?/g, "").replace(/url\((\/(?:fonts|img)\/[\w.-]+)\)/g, (_, f) => `url(${data(f)})`).replace(/src="(\/img\/[\w.-]+)"/g, (_, f) => `src="${data(f)}"`).replace('href="/img/icon.png"', () => `href="${data("/img/icon.png")}"`).replace('<script src="/js/site.js" defer></script>', () => "<script>" + readFileSync("public/js/site.js", "utf8").replaceAll("__LIVE_SITE__", live).replaceAll("</script", "<\\/script") + "</script>"));
}
console.log("site bundle, SDK, agent package", site);

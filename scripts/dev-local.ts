// Local test harness for the Vercel deployment path (NOT used in production).
// Serves public/ statically and routes /api/* to the same serverless
// function Vercel runs (api/index.ts), backed by a local file: libSQL DB.
// Run:  npm run dev:vercel        (http://localhost:3100)
// Uses Node's built-in TypeScript type stripping (Node >= 22.6).
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
// @ts-ignore - plain handler import
import handler from "../api/index.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.LOCAL_PORT || 3100);

const server = createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  if (url.pathname.startsWith("/api/")) {
    await (handler as any)(req, res);
    return;
  }
  const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
  const types: Record<string, string> = {
    "index.html": "text/html; charset=utf-8",
    "logo.png": "image/png",
  };
  if (types[file]) {
    try {
      const data = await readFile(join(root, "public", file));
      res.writeHead(200, { "Content-Type": types[file] });
      res.end(data);
      return;
    } catch { /* fall through */ }
  }
  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("Not found");
});
server.listen(PORT, () => console.log(`Local Vercel-path harness on http://localhost:${PORT}`));

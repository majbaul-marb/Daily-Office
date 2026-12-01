// Vercel serverless function entry (Node runtime).
// vercel.json rewrites every /api/* request to this function; all routing
// and behaviour live in ./_lib.ts (shared with the local test harness).
import type { IncomingMessage, ServerResponse } from "node:http";
import { handleApi } from "./_lib.js";

export const config = { maxDuration: 30 };

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  try {
    const url = new URL(req.url || "/", "http://localhost");
    let body: any = {};
    if (req.method && ["POST", "PUT", "PATCH"].includes(req.method.toUpperCase())) {
      const raw = await readBody(req);
      if (raw) { try { body = JSON.parse(raw); } catch { body = {}; } }
    }
    const { status, data } = await handleApi({
      method: req.method || "GET",
      path: url.pathname,
      query: url.searchParams,
      session: (req.headers["x-session"] as string) || null,
      body,
    });
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(data));
  } catch (e: any) {
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "server_error", detail: String(e?.message || e) }));
  }
}

// Office Daily Work Dashboard — standalone server (Bun, no dependencies)
// Storage: bun:sqlite. Auth: salted password hash via Bun.password.
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join, dirname } from "node:path";

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || join(import.meta.dir, "..", "data");
mkdirSync(DATA_DIR, { recursive: true });
const db = new Database(join(DATA_DIR, "office-dashboard.db"));
db.exec("PRAGMA journal_mode = WAL;");

db.exec(`
CREATE TABLE IF NOT EXISTS auth (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  password_hash TEXT,
  username TEXT
);
INSERT OR IGNORE INTO auth (id) VALUES (1);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS profile (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  name TEXT NOT NULL DEFAULT '',
  mobile TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'Admin',
  photo TEXT
);
INSERT OR IGNORE INTO profile (id) VALUES (1);
CREATE TABLE IF NOT EXISTS departments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  sort INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS meetings (
  dept_id INTEGER NOT NULL,
  year INTEGER NOT NULL,
  month INTEGER NOT NULL,
  done INTEGER NOT NULL DEFAULT 0,
  date TEXT,
  notes TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (dept_id, year, month)
);
CREATE TABLE IF NOT EXISTS legal_cards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  last_hearing TEXT,
  next_hearing TEXT,
  last_result TEXT,
  checked_at TEXT
);
CREATE TABLE IF NOT EXISTS todos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  text TEXT NOT NULL,
  done INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
`);

const DEPARTMENTS = [
  "Field Force Management Department",
  "Finance & Accounts Department",
  "Internal Audit & Compliance",
  "Distribution Department",
  "International Business Department",
  "Supply Chain Management Department",
  "Regulatory Affairs Department",
  "Training & Development Department",
  "Company Secretariat & Share Department",
  "HR & Administration Department",
  "Information Technology & Management Information System",
  "Logistics Department",
  "Product Management Department",
];
const LEGAL_SEED = {
  name: "51/2025",
  url: "https://www.supremecourt.gov.bd/web/case_history/case_history.php?div_id=1&case_type_id=35&case_number=51&year=2025&tender_no=",
};

if ((db.query("SELECT COUNT(*) c FROM departments").get() as any).c === 0) {
  const ins = db.prepare("INSERT INTO departments (name, sort) VALUES (?, ?)");
  DEPARTMENTS.forEach((n, i) => ins.run(n, i));
}
if ((db.query("SELECT COUNT(*) c FROM legal_cards").get() as any).c === 0) {
  db.prepare("INSERT INTO legal_cards (name, url) VALUES (?, ?)").run(LEGAL_SEED.name, LEGAL_SEED.url);
}

// ---------- helpers ----------
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

function getAuth() {
  return db.query("SELECT password_hash, username FROM auth WHERE id = 1").get() as any;
}
function makeToken() {
  const t = crypto.randomUUID() + crypto.randomUUID();
  db.prepare("INSERT INTO sessions (token, created_at) VALUES (?, ?)").run(t, Date.now());
  return t;
}
function authed(req: Request) {
  const t = req.headers.get("x-session") || "";
  if (!t) return false;
  return !!(db.query("SELECT token FROM sessions WHERE token = ?").get(t) as any);
}
async function body(req: Request) {
  try { return await req.json(); } catch { return {}; }
}

// ---------- hearing collection ----------
function dhakaToday(): string {
  // YYYY-MM-DD in Asia/Dhaka
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dhaka" }).format(new Date());
}
function parseDMY(s: string): string | null {
  const m = s.match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (!m) return null;
  let y = Number(m[3]); if (y < 100) y += 2000;
  const d = new Date(Date.UTC(y, Number(m[2]) - 1, Number(m[1])));
  if (isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}
export function computeHearings(html: string, today = dhakaToday()) {
  // Strip tags but keep cell boundaries so we can pair dates with result text.
  const text = html.replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<\/(td|tr|div|p)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ");
  const lines = text.split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);
  type Entry = { date: string; result: string };
  const entries: Entry[] = [];
  for (const line of lines) {
    const dm = line.match(/\d{1,2}\/\d{1,2}\/\d{2,4}/);
    if (!dm) continue;
    const iso = parseDMY(dm[0]);
    if (!iso) continue;
    // Result text: whatever follows the date on the same line, trimmed of separators.
    let rest = line.slice(line.indexOf(dm[0]) + dm[0].length).replace(/^[\s:;.,|/-]+/, "").trim();
    entries.push({ date: iso, result: rest });
  }
  // Also collect future dates mentioned inside result phrases ("Fixed on 01/12/26 ...")
  const futureMentions: string[] = [];
  for (const e of entries) {
    const fm = e.result.match(/(?:fixed on|adjourned to|fixed for|on)\s+(\d{1,2}\/\d{1,2}\/\d{2,4})/i);
    if (fm) { const iso = parseDMY(fm[1]); if (iso) futureMentions.push(iso); }
  }
  const past = entries.filter((e) => e.date <= today).sort((a, b) => (a.date < b.date ? -1 : 1));
  const last = past.length ? past[past.length - 1] : null;
  const futureDates = [...entries.map((e) => e.date), ...futureMentions].filter((d) => d > today).sort();
  return {
    lastHearing: last ? last.date : null,
    lastResult: last ? last.result || "" : null,
    nextHearing: futureDates.length ? futureDates[0] : null,
  };
}
async function refreshLegal(cardId?: number) {
  const cards = (cardId
    ? db.query("SELECT * FROM legal_cards WHERE id = ?").all(cardId)
    : db.query("SELECT * FROM legal_cards").all()) as any[];
  const results: any[] = [];
  for (const card of cards) {
    try {
      const res = await fetch(card.url, { headers: { "User-Agent": "Mozilla/5.0" } });
      if (!res.ok) throw new Error("http " + res.status);
      const html = await res.text();
      const h = computeHearings(html);
      const checked = new Date().toISOString();
      db.prepare("UPDATE legal_cards SET last_hearing = ?, next_hearing = ?, last_result = ?, checked_at = ? WHERE id = ?")
        .run(h.lastHearing, h.nextHearing, h.lastResult, checked, card.id);
      results.push({ id: card.id, status: "updated", ...h });
    } catch (e: any) {
      results.push({ id: card.id, status: "failed", error: String(e?.message || e) });
    }
  }
  return results;
}

// ---------- routes ----------
const server = Bun.serve({
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);
    const p = url.pathname;

    // static client
    if (p === "/" || p === "/index.html") {
      return new Response(Bun.file(join(import.meta.dir, "..", "public", "index.html")), { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }
    if (p === "/logo.png") {
      return new Response(Bun.file(join(import.meta.dir, "..", "public", "logo.png")), { headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" } });
    }
    if (!p.startsWith("/api/")) return new Response("Not found", { status: 404 });

    // ---- auth (public) ----
    if (p === "/api/auth/state" && req.method === "GET") {
      const a = getAuth();
      return json({ passwordSet: !!a.password_hash, usernameSet: !!a.username });
    }
    if (p === "/api/auth/setup" && req.method === "POST") {
      const a = getAuth();
      if (a.password_hash) return json({ ok: false, error: "already_set" }, 400);
      const b = await body(req);
      if (!b.password || String(b.password).length < 4) return json({ ok: false, error: "weak_password" }, 400);
      const hash = await Bun.password.hash(String(b.password));
      db.prepare("UPDATE auth SET password_hash = ? WHERE id = 1").run(hash);
      return json({ ok: true, token: makeToken() });
    }
    if (p === "/api/auth/login" && req.method === "POST") {
      const a = getAuth();
      const b = await body(req);
      if (!a.password_hash) return json({ ok: false, error: "not_set" }, 400);
      if (b.username != null && String(b.username).trim() !== "") {
        if (!a.username || String(b.username).trim().toLowerCase() !== String(a.username).toLowerCase())
          return json({ ok: false, error: "bad_username" });
      }
      const okPw = await Bun.password.verify(String(b.password || ""), a.password_hash);
      if (!okPw) return json({ ok: false, error: "bad_password" });
      return json({ ok: true, token: makeToken() });
    }

    if (!authed(req)) return json({ ok: false, error: "unauthorized" }, 401);

    if (p === "/api/auth/logout" && req.method === "POST") {
      db.prepare("DELETE FROM sessions WHERE token = ?").run(req.headers.get("x-session"));
      return json({ ok: true });
    }
    if (p === "/api/auth/change-password" && req.method === "POST") {
      const a = getAuth();
      const b = await body(req);
      const okPw = await Bun.password.verify(String(b.current || ""), a.password_hash);
      if (!okPw) return json({ ok: false, error: "bad_password" });
      if (!b.next || String(b.next).length < 4) return json({ ok: false, error: "weak_password" }, 400);
      db.prepare("UPDATE auth SET password_hash = ? WHERE id = 1").run(await Bun.password.hash(String(b.next)));
      return json({ ok: true });
    }

    // ---- profile ----
    if (p === "/api/profile" && req.method === "GET") {
      const prof = db.query("SELECT name, mobile, role, photo FROM profile WHERE id = 1").get() as any;
      const a = getAuth();
      return json({ ...prof, username: a.username || "" });
    }
    if (p === "/api/profile" && req.method === "POST") {
      const b = await body(req);
      const cur = db.query("SELECT * FROM profile WHERE id = 1").get() as any;
      db.prepare("UPDATE profile SET name = ?, mobile = ?, role = ?, photo = ? WHERE id = 1").run(
        b.name != null ? String(b.name) : cur.name,
        b.mobile != null ? String(b.mobile) : cur.mobile,
        b.role != null ? String(b.role) : cur.role,
        b.photo !== undefined ? b.photo : cur.photo
      );
      if (b.username !== undefined) {
        db.prepare("UPDATE auth SET username = ? WHERE id = 1").run(b.username ? String(b.username).trim() : null);
      }
      return json({ ok: true });
    }

    // ---- departments & meetings ----
    if (p === "/api/departments" && req.method === "GET") {
      return json(db.query("SELECT * FROM departments ORDER BY sort, id").all());
    }
    if (p === "/api/departments" && req.method === "POST") {
      const b = await body(req);
      const r = db.prepare("INSERT INTO departments (name, sort) VALUES (?, (SELECT COALESCE(MAX(sort),0)+1 FROM departments))").run(String(b.name || "").trim());
      return json({ ok: true, id: r.lastInsertRowid });
    }
    if (p === "/api/departments/update" && req.method === "POST") {
      const b = await body(req);
      db.prepare("UPDATE departments SET name = ? WHERE id = ?").run(String(b.name || "").trim(), b.id);
      return json({ ok: true });
    }
    if (p === "/api/departments/delete" && req.method === "POST") {
      const b = await body(req);
      db.prepare("DELETE FROM meetings WHERE dept_id = ?").run(b.id);
      db.prepare("DELETE FROM departments WHERE id = ?").run(b.id);
      return json({ ok: true });
    }
    if (p === "/api/meetings" && req.method === "GET") {
      const year = Number(url.searchParams.get("year")), month = Number(url.searchParams.get("month"));
      return json(db.query("SELECT * FROM meetings WHERE year = ? AND month = ?").all(year, month));
    }
    if (p === "/api/meetings/all" && req.method === "GET") {
      const year = Number(url.searchParams.get("year"));
      return json(db.query("SELECT * FROM meetings WHERE year = ?").all(year));
    }
    if (p === "/api/meetings/set" && req.method === "POST") {
      const b = await body(req);
      db.prepare(`INSERT INTO meetings (dept_id, year, month, done, date, notes) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(dept_id, year, month) DO UPDATE SET done = excluded.done, date = excluded.date, notes = excluded.notes`)
        .run(b.deptId, b.year, b.month, b.done ? 1 : 0, b.date || null, b.notes || "");
      return json({ ok: true });
    }

    // ---- todos ----
    if (p === "/api/todos" && req.method === "GET") {
      return json(db.query("SELECT * FROM todos ORDER BY id").all());
    }
    if (p === "/api/todos" && req.method === "POST") {
      const b = await body(req);
      const r = db.prepare("INSERT INTO todos (text, created_at) VALUES (?, ?)").run(String(b.text || "").trim(), Date.now());
      return json({ ok: true, id: r.lastInsertRowid });
    }
    if (p === "/api/todos/toggle" && req.method === "POST") {
      const b = await body(req);
      db.prepare("UPDATE todos SET done = ? WHERE id = ?").run(b.done ? 1 : 0, b.id);
      return json({ ok: true });
    }
    if (p === "/api/todos/delete" && req.method === "POST") {
      const b = await body(req);
      db.prepare("DELETE FROM todos WHERE id = ?").run(b.id);
      return json({ ok: true });
    }
    if (p === "/api/todos/clear-done" && req.method === "POST") {
      db.prepare("DELETE FROM todos WHERE done = 1").run();
      return json({ ok: true });
    }

    // ---- legal ----
    if (p === "/api/legal" && req.method === "GET") {
      return json(db.query("SELECT * FROM legal_cards ORDER BY id").all());
    }
    if (p === "/api/legal" && req.method === "POST") {
      const b = await body(req);
      const r = db.prepare("INSERT INTO legal_cards (name, url) VALUES (?, ?)").run(String(b.name || "").trim(), String(b.url || "").trim());
      return json({ ok: true, id: r.lastInsertRowid });
    }
    if (p === "/api/legal/delete" && req.method === "POST") {
      const b = await body(req);
      db.prepare("DELETE FROM legal_cards WHERE id = ?").run(b.id);
      return json({ ok: true });
    }
    if (p === "/api/legal/refresh" && req.method === "POST") {
      const b = await body(req);
      return json({ ok: true, results: await refreshLegal(b.id) });
    }

    return json({ ok: false, error: "not_found" }, 404);
  },
});

console.log(`Office Daily Work Dashboard listening on http://localhost:${server.port} (data: ${DATA_DIR})`);

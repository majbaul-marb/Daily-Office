// Office Daily Work Dashboard — shared API core for the Vercel deployment.
// Ported from server/index.ts (Bun + bun:sqlite) to Node + @libsql/client
// (Turso). Behaviour, routes, status codes and error strings are identical
// to the Bun version. Password hashing uses node:crypto scrypt because
// Bun.password is not available on Vercel's Node runtime.
import { createClient, type Client, type ResultSet } from "@libsql/client";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";

// ---------- storage ----------
const DB_URL = process.env.TURSO_DATABASE_URL || "file:./data/office-dashboard.db";
if (DB_URL.startsWith("file:")) {
  const p = resolve(DB_URL.slice("file:".length).replace(/^\/\//, ""));
  try { mkdirSync(dirname(p), { recursive: true }); } catch { /* read-only fs: ignore */ }
}
const db: Client = createClient({
  url: DB_URL,
  authToken: process.env.TURSO_AUTH_TOKEN || undefined,
});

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

let initPromise: Promise<void> | null = null;
function init(): Promise<void> {
  if (!initPromise) {
    initPromise = (async () => {
      await db.executeMultiple(`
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
      const dc = await db.execute("SELECT COUNT(*) AS c FROM departments");
      if (Number(dc.rows[0].c) === 0) {
        await db.batch(
          DEPARTMENTS.map((n, i) => ({
            sql: "INSERT INTO departments (name, sort) VALUES (?, ?)",
            args: [n, i],
          })),
          "write"
        );
      }
      const lc = await db.execute("SELECT COUNT(*) AS c FROM legal_cards");
      if (Number(lc.rows[0].c) === 0) {
        await db.execute({
          sql: "INSERT INTO legal_cards (name, url) VALUES (?, ?)",
          args: [LEGAL_SEED.name, LEGAL_SEED.url],
        });
      }
    })();
  }
  return initPromise;
}

// ---------- helpers ----------
function rowsOf(rs: ResultSet): Record<string, unknown>[] {
  return rs.rows.map((r) => {
    const o: Record<string, unknown> = {};
    for (const c of rs.columns) o[c] = (r as any)[c];
    return o;
  });
}
async function one(sql: string, args: unknown[] = []) {
  const rs = await db.execute({ sql, args: args as any });
  return rs.rows.length ? rowsOf(rs)[0] : null;
}
async function all(sql: string, args: unknown[] = []) {
  const rs = await db.execute({ sql, args: args as any });
  return rowsOf(rs);
}
async function run(sql: string, args: unknown[] = []) {
  const rs = await db.execute({ sql, args: args as any });
  return { lastInsertRowid: rs.lastInsertRowid != null ? Number(rs.lastInsertRowid) : null };
}

// Password hashing: scrypt, stored as "scrypt:<saltHex>:<hashHex>".
function hashPassword(pw: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(pw, salt, 64);
  return `scrypt:${salt.toString("hex")}:${hash.toString("hex")}`;
}
function verifyPassword(pw: string, stored: string): boolean {
  try {
    const [scheme, saltHex, hashHex] = String(stored).split(":");
    if (scheme !== "scrypt" || !saltHex || !hashHex) return false;
    const expected = Buffer.from(hashHex, "hex");
    const actual = scryptSync(pw, Buffer.from(saltHex, "hex"), expected.length);
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

async function getAuth() {
  return (await one("SELECT password_hash, username FROM auth WHERE id = 1")) as any;
}
async function makeToken() {
  const t = randomUUID() + randomUUID();
  await run("INSERT INTO sessions (token, created_at) VALUES (?, ?)", [t, Date.now()]);
  return t;
}
async function authed(token: string | null) {
  if (!token) return false;
  return !!(await one("SELECT token FROM sessions WHERE token = ?", [token]));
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
// Text of one table cell with markup removed (used by computeHearings).
function cellText(fragment: string): string {
  return fragment
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
}
export function computeHearings(html: string, today = dhakaToday()) {
  type Entry = { date: string; result: string };
  const entries: Entry[] = [];
  // The case-history page lists every hearing as a PAIR of table rows:
  //   <tr><td>Hearing N :</td><td>DD/MM/YY  COURT ... bench ...</td></tr>
  //   <tr><td>Result :</td><td>result text (may be empty)</td></tr>
  // in descending date order. The Result text therefore lives in the row
  // BELOW its hearing — a flat line scan can never see it (it only finds
  // text sharing a line with the date), which is why lastResult always
  // came back "". Parse row-by-row and attach each Result row to the
  // Hearing row directly above it: the displayed Result is the result of
  // the row whose date is the Last Hearing date.
  const rowMatches = html.match(/<tr[\s\S]*?<\/tr>/gi) || [];
  let pending: Entry | null = null;
  for (const rowHtml of rowMatches) {
    const cells = [...rowHtml.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => cellText(m[1]));
    if (!cells.length) continue;
    const label = cells[0] || "";
    if (/^result\b/i.test(label)) {
      if (pending) { pending.result = cells.slice(1).join(" ").trim(); pending = null; }
      continue;
    }
    if (/^hearing\b/i.test(label)) {
      let iso: string | null = null;
      for (const c of cells) {
        const dm = c.match(/\d{1,2}\/\d{1,2}\/\d{2,4}/);
        if (dm) { iso = parseDMY(dm[0]); if (iso) break; }
      }
      if (iso) { pending = { date: iso, result: "" }; entries.push(pending); }
    }
  }
  if (!entries.length) {
    // Fallback for differently-shaped pages: the original line-based scan
    // (date plus whatever text follows it on the same line).
    const text = html.replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<\/(td|tr|div|p)>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/g, " ");
    const lines = text.split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);
    for (const line of lines) {
      const dm = line.match(/\d{1,2}\/\d{1,2}\/\d{2,4}/);
      if (!dm) continue;
      const iso = parseDMY(dm[0]);
      if (!iso) continue;
      const rest = line.slice(line.indexOf(dm[0]) + dm[0].length).replace(/^[\s:;.,|/-]+/, "").trim();
      entries.push({ date: iso, result: rest });
    }
  }
  // Also collect future dates mentioned inside result phrases. The court
  // writes them with dots as often as slashes ("Fixed on 29.7.2025.").
  const futureMentions: string[] = [];
  for (const e of entries) {
    const fm = e.result.match(/(?:fixed on|adjourned to|fixed for|on)\s+(\d{1,2})[\/.](\d{1,2})[\/.](\d{2,4})/i);
    if (fm) { const iso = parseDMY(`${fm[1]}/${fm[2]}/${fm[3]}`); if (iso) futureMentions.push(iso); }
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
    ? await all("SELECT * FROM legal_cards WHERE id = ?", [cardId])
    : await all("SELECT * FROM legal_cards")) as any[];
  // Fetch every card's court page concurrently — the court site is slow, and
  // a sequential loop made a multi-card refresh wait for one page after
  // another. Result order still matches the card order.
  return Promise.all(cards.map(async (card) => {
    try {
      const res = await fetch(card.url, { headers: { "User-Agent": "Mozilla/5.0" } });
      if (!res.ok) throw new Error("http " + res.status);
      const html = await res.text();
      const h = computeHearings(html);
      const checked = new Date().toISOString();
      await run("UPDATE legal_cards SET last_hearing = ?, next_hearing = ?, last_result = ?, checked_at = ? WHERE id = ?",
        [h.lastHearing, h.nextHearing, h.lastResult, checked, card.id]);
      return { id: card.id, status: "updated", ...h };
    } catch (e: any) {
      return { id: card.id, status: "failed", error: String(e?.message || e) };
    }
  }));
}

// ---------- request handling ----------
export interface ApiRequest {
  method: string;
  path: string; // e.g. "/api/todos"
  query: URLSearchParams;
  session: string | null; // x-session header
  body: any; // parsed JSON body ({} when absent/invalid)
}
export interface ApiResponse {
  status: number;
  data: unknown;
}
const resp = (data: unknown, status = 200): ApiResponse => ({ status, data });

export async function handleApi(req: ApiRequest): Promise<ApiResponse> {
  await init();
  const p = req.path;
  const method = req.method.toUpperCase();
  const b = req.body || {};

  // ---- auth (public) ----
  if (p === "/api/auth/state" && method === "GET") {
    const a = await getAuth();
    return resp({ passwordSet: !!a.password_hash, usernameSet: !!a.username });
  }
  if (p === "/api/auth/setup" && method === "POST") {
    const a = await getAuth();
    if (a.password_hash) return resp({ ok: false, error: "already_set" }, 400);
    if (!b.password || String(b.password).length < 4) return resp({ ok: false, error: "weak_password" }, 400);
    await run("UPDATE auth SET password_hash = ? WHERE id = 1", [hashPassword(String(b.password))]);
    return resp({ ok: true, token: await makeToken() });
  }
  if (p === "/api/auth/login" && method === "POST") {
    const a = await getAuth();
    if (!a.password_hash) return resp({ ok: false, error: "not_set" }, 400);
    if (b.username != null && String(b.username).trim() !== "") {
      if (!a.username || String(b.username).trim().toLowerCase() !== String(a.username).toLowerCase())
        return resp({ ok: false, error: "bad_username" });
    }
    if (!verifyPassword(String(b.password || ""), a.password_hash))
      return resp({ ok: false, error: "bad_password" });
    return resp({ ok: true, token: await makeToken() });
  }

  if (!(await authed(req.session))) return resp({ ok: false, error: "unauthorized" }, 401);

  if (p === "/api/auth/logout" && method === "POST") {
    await run("DELETE FROM sessions WHERE token = ?", [req.session]);
    return resp({ ok: true });
  }
  if (p === "/api/auth/change-password" && method === "POST") {
    const a = await getAuth();
    if (!verifyPassword(String(b.current || ""), a.password_hash))
      return resp({ ok: false, error: "bad_password" });
    if (!b.next || String(b.next).length < 4) return resp({ ok: false, error: "weak_password" }, 400);
    await run("UPDATE auth SET password_hash = ? WHERE id = 1", [hashPassword(String(b.next))]);
    return resp({ ok: true });
  }

  // ---- profile ----
  if (p === "/api/profile" && method === "GET") {
    const prof = (await one("SELECT name, mobile, role, photo FROM profile WHERE id = 1")) as any;
    const a = await getAuth();
    return resp({ ...prof, username: a.username || "" });
  }
  if (p === "/api/profile" && method === "POST") {
    const cur = (await one("SELECT * FROM profile WHERE id = 1")) as any;
    await run("UPDATE profile SET name = ?, mobile = ?, role = ?, photo = ? WHERE id = 1", [
      b.name != null ? String(b.name) : cur.name,
      b.mobile != null ? String(b.mobile) : cur.mobile,
      b.role != null ? String(b.role) : cur.role,
      b.photo !== undefined ? b.photo : cur.photo,
    ]);
    if (b.username !== undefined) {
      await run("UPDATE auth SET username = ? WHERE id = 1", [b.username ? String(b.username).trim() : null]);
    }
    return resp({ ok: true });
  }

  // ---- departments & meetings ----
  if (p === "/api/departments" && method === "GET") {
    return resp(await all("SELECT * FROM departments ORDER BY sort, id"));
  }
  if (p === "/api/departments" && method === "POST") {
    const r = await run("INSERT INTO departments (name, sort) VALUES (?, (SELECT COALESCE(MAX(sort),0)+1 FROM departments))",
      [String(b.name || "").trim()]);
    return resp({ ok: true, id: r.lastInsertRowid });
  }
  if (p === "/api/departments/update" && method === "POST") {
    await run("UPDATE departments SET name = ? WHERE id = ?", [String(b.name || "").trim(), b.id]);
    return resp({ ok: true });
  }
  if (p === "/api/departments/delete" && method === "POST") {
    await run("DELETE FROM meetings WHERE dept_id = ?", [b.id]);
    await run("DELETE FROM departments WHERE id = ?", [b.id]);
    return resp({ ok: true });
  }
  if (p === "/api/meetings" && method === "GET") {
    const year = Number(req.query.get("year")), month = Number(req.query.get("month"));
    return resp(await all("SELECT * FROM meetings WHERE year = ? AND month = ?", [year, month]));
  }
  if (p === "/api/meetings/all" && method === "GET") {
    const year = Number(req.query.get("year"));
    return resp(await all("SELECT * FROM meetings WHERE year = ?", [year]));
  }
  if (p === "/api/meetings/set" && method === "POST") {
    await run(`INSERT INTO meetings (dept_id, year, month, done, date, notes) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(dept_id, year, month) DO UPDATE SET done = excluded.done, date = excluded.date, notes = excluded.notes`,
      [b.deptId, b.year, b.month, b.done ? 1 : 0, b.date || null, b.notes || ""]);
    return resp({ ok: true });
  }

  // ---- todos ----
  if (p === "/api/todos" && method === "GET") {
    return resp(await all("SELECT * FROM todos ORDER BY id"));
  }
  if (p === "/api/todos" && method === "POST") {
    const r = await run("INSERT INTO todos (text, created_at) VALUES (?, ?)", [String(b.text || "").trim(), Date.now()]);
    return resp({ ok: true, id: r.lastInsertRowid });
  }
  if (p === "/api/todos/toggle" && method === "POST") {
    await run("UPDATE todos SET done = ? WHERE id = ?", [b.done ? 1 : 0, b.id]);
    return resp({ ok: true });
  }
  if (p === "/api/todos/delete" && method === "POST") {
    await run("DELETE FROM todos WHERE id = ?", [b.id]);
    return resp({ ok: true });
  }
  if (p === "/api/todos/clear-done" && method === "POST") {
    await run("DELETE FROM todos WHERE done = 1");
    return resp({ ok: true });
  }

  // ---- legal ----
  if (p === "/api/legal" && method === "GET") {
    return resp(await all("SELECT * FROM legal_cards ORDER BY id"));
  }
  if (p === "/api/legal" && method === "POST") {
    const r = await run("INSERT INTO legal_cards (name, url) VALUES (?, ?)",
      [String(b.name || "").trim(), String(b.url || "").trim()]);
    return resp({ ok: true, id: r.lastInsertRowid });
  }
  if (p === "/api/legal/delete" && method === "POST") {
    await run("DELETE FROM legal_cards WHERE id = ?", [b.id]);
    return resp({ ok: true });
  }
  if (p === "/api/legal/refresh" && method === "POST") {
    return resp({ ok: true, results: await refreshLegal(b.id) });
  }

  return resp({ ok: false, error: "not_found" }, 404);
}

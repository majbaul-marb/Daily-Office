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
CREATE TABLE IF NOT EXISTS notices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  date TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
`);
      // Additive migrations (Dec 2 feature round): existing live rows
      // survive — new columns arrive with defaults, never a table rebuild.
      const todoCols = await all("PRAGMA table_info(todos)");
      if (!todoCols.some((c: any) => c.name === "due_date")) {
        await run("ALTER TABLE todos ADD COLUMN due_date TEXT");
      }
      const legalCols = await all("PRAGMA table_info(legal_cards)");
      if (!legalCols.some((c: any) => c.name === "urgent")) {
        await run("ALTER TABLE legal_cards ADD COLUMN urgent INTEGER NOT NULL DEFAULT 0");
      }
      const deptCols = await all("PRAGMA table_info(departments)");
      for (const col of ["contact_name", "contact_phone", "contact_email"]) {
        if (!deptCols.some((c: any) => c.name === col)) {
          await run(`ALTER TABLE departments ADD COLUMN ${col} TEXT`);
        }
      }
      // Department order (drag-to-reorder in Settings): the `sort`
      // column is the master order for every department list in the
      // app. Very old databases may not have it yet — add it and
      // backfill from the current (id) order so nothing visibly moves.
      if (!deptCols.some((c: any) => c.name === "sort")) {
        await run("ALTER TABLE departments ADD COLUMN sort INTEGER NOT NULL DEFAULT 0");
        await run("UPDATE departments SET sort = (SELECT COUNT(*) FROM departments d2 WHERE d2.id < departments.id)");
      }
      const meetCols = await all("PRAGMA table_info(meetings)");
      if (!meetCols.some((c: any) => c.name === "minutes")) {
        await run("ALTER TABLE meetings ADD COLUMN minutes TEXT");
      }
      await db.execute(`CREATE TABLE IF NOT EXISTS legal_diary (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        card_id INTEGER NOT NULL,
        date TEXT,
        note TEXT NOT NULL DEFAULT '',
        advocate TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      )`);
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
    const cur = (await one("SELECT * FROM departments WHERE id = ?", [b.id])) as any;
    if (!cur) return resp({ ok: false, error: "not_found" }, 404);
    await run("UPDATE departments SET name = ?, contact_name = ?, contact_phone = ?, contact_email = ? WHERE id = ?", [
      b.name !== undefined ? String(b.name).trim() : cur.name,
      b.contactName !== undefined ? (b.contactName ? String(b.contactName).trim() : null) : cur.contact_name,
      b.contactPhone !== undefined ? (b.contactPhone ? String(b.contactPhone).trim() : null) : cur.contact_phone,
      b.contactEmail !== undefined ? (b.contactEmail ? String(b.contactEmail).trim() : null) : cur.contact_email,
      b.id,
    ]);
    return resp({ ok: true });
  }
  if (p === "/api/departments/delete" && method === "POST") {
    await run("DELETE FROM meetings WHERE dept_id = ?", [b.id]);
    await run("DELETE FROM departments WHERE id = ?", [b.id]);
    return resp({ ok: true });
  }
  if (p === "/api/departments/reorder" && method === "POST") {
    // Save the full department order from a Settings drag: `ids` in
    // the desired order. Listed ids take the leading positions in the
    // given order; any existing department the list omits (e.g. one
    // added in another tab a moment ago) keeps its current relative
    // order after them, and unknown ids are ignored — the stored
    // `sort` values are then renumbered 0..n-1 in that final order,
    // which is what GET /api/departments sorts by everywhere.
    if (!Array.isArray(b.ids)) return resp({ ok: false, error: "bad_order" }, 400);
    const wanted = [...new Set(b.ids.map((x: unknown) => Number(x)).filter((n: number) => Number.isFinite(n)))];
    if (!wanted.length) return resp({ ok: false, error: "bad_order" }, 400);
    const current = (await all("SELECT id FROM departments ORDER BY sort, id")) as any[];
    const existing = new Set(current.map((d: any) => Number(d.id)));
    const head = wanted.filter((id: number) => existing.has(id));
    const tail = current.map((d: any) => Number(d.id)).filter((id: number) => !head.includes(id));
    const final = [...head, ...tail];
    await db.batch(
      final.map((id, i) => ({ sql: "UPDATE departments SET sort = ? WHERE id = ?", args: [i, id] })),
      "write"
    );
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
    // Minutes live on the same row but are edited separately — preserve
    // them unless the caller explicitly sends a minutes value.
    const existing = (await one("SELECT minutes FROM meetings WHERE dept_id = ? AND year = ? AND month = ?",
      [b.deptId, b.year, b.month])) as any;
    const minutes = b.minutes !== undefined ? (b.minutes ? String(b.minutes) : null) : (existing ? existing.minutes : null);
    await run(`INSERT INTO meetings (dept_id, year, month, done, date, notes, minutes) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(dept_id, year, month) DO UPDATE SET done = excluded.done, date = excluded.date, notes = excluded.notes, minutes = excluded.minutes`,
      [b.deptId, b.year, b.month, b.done ? 1 : 0, b.date || null, b.notes || "", minutes]);
    return resp({ ok: true });
  }
  if (p === "/api/meetings/minutes" && method === "POST") {
    const existing = (await one("SELECT * FROM meetings WHERE dept_id = ? AND year = ? AND month = ?",
      [b.deptId, b.year, b.month])) as any;
    if (existing) {
      await run("UPDATE meetings SET minutes = ? WHERE dept_id = ? AND year = ? AND month = ?",
        [b.minutes ? String(b.minutes) : null, b.deptId, b.year, b.month]);
    } else {
      await run("INSERT INTO meetings (dept_id, year, month, done, date, notes, minutes) VALUES (?, ?, ?, 0, NULL, '', ?)",
        [b.deptId, b.year, b.month, b.minutes ? String(b.minutes) : null]);
    }
    return resp({ ok: true });
  }

  // ---- todos ----
  if (p === "/api/todos" && method === "GET") {
    return resp(await all("SELECT * FROM todos ORDER BY id"));
  }
  if (p === "/api/todos" && method === "POST") {
    const r = await run("INSERT INTO todos (text, created_at, due_date) VALUES (?, ?, ?)",
      [String(b.text || "").trim(), Date.now(), b.dueDate ? String(b.dueDate) : null]);
    return resp({ ok: true, id: r.lastInsertRowid });
  }
  if (p === "/api/todos/update" && method === "POST") {
    const cur = (await one("SELECT * FROM todos WHERE id = ?", [b.id])) as any;
    if (!cur) return resp({ ok: false, error: "not_found" }, 404);
    await run("UPDATE todos SET text = ?, due_date = ? WHERE id = ?", [
      b.text !== undefined ? String(b.text).trim() : cur.text,
      b.dueDate !== undefined ? (b.dueDate ? String(b.dueDate) : null) : cur.due_date,
      b.id,
    ]);
    return resp({ ok: true });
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
    await run("DELETE FROM legal_diary WHERE card_id = ?", [b.id]);
    await run("DELETE FROM legal_cards WHERE id = ?", [b.id]);
    return resp({ ok: true });
  }
  if (p === "/api/legal/urgent" && method === "POST") {
    await run("UPDATE legal_cards SET urgent = ? WHERE id = ?", [b.urgent ? 1 : 0, b.id]);
    return resp({ ok: true });
  }

  // ---- case diary (text entries per legal card; no document uploads) ----
  if (p === "/api/legal/diary" && method === "GET") {
    return resp(await all("SELECT * FROM legal_diary ORDER BY date DESC, id DESC"));
  }
  if (p === "/api/legal/diary" && method === "POST") {
    const r = await run("INSERT INTO legal_diary (card_id, date, note, advocate, created_at) VALUES (?, ?, ?, ?, ?)",
      [b.cardId, b.date ? String(b.date) : null, String(b.note || ""), String(b.advocate || ""), Date.now()]);
    return resp({ ok: true, id: r.lastInsertRowid });
  }
  if (p === "/api/legal/diary/update" && method === "POST") {
    const cur = (await one("SELECT * FROM legal_diary WHERE id = ?", [b.id])) as any;
    if (!cur) return resp({ ok: false, error: "not_found" }, 404);
    await run("UPDATE legal_diary SET date = ?, note = ?, advocate = ? WHERE id = ?", [
      b.date !== undefined ? (b.date ? String(b.date) : null) : cur.date,
      b.note !== undefined ? String(b.note) : cur.note,
      b.advocate !== undefined ? String(b.advocate) : cur.advocate,
      b.id,
    ]);
    return resp({ ok: true });
  }
  if (p === "/api/legal/diary/delete" && method === "POST") {
    await run("DELETE FROM legal_diary WHERE id = ?", [b.id]);
    return resp({ ok: true });
  }

  // ---- notices ----
  if (p === "/api/notices" && method === "GET") {
    return resp(await all("SELECT * FROM notices ORDER BY pinned DESC, id DESC"));
  }
  if (p === "/api/notices" && method === "POST") {
    const r = await run("INSERT INTO notices (title, body, date, pinned, created_at) VALUES (?, ?, ?, ?, ?)",
      [String(b.title || "").trim(), String(b.body || ""), b.date ? String(b.date) : null, b.pinned ? 1 : 0, Date.now()]);
    return resp({ ok: true, id: r.lastInsertRowid });
  }
  if (p === "/api/notices/update" && method === "POST") {
    const cur = (await one("SELECT * FROM notices WHERE id = ?", [b.id])) as any;
    if (!cur) return resp({ ok: false, error: "not_found" }, 404);
    await run("UPDATE notices SET title = ?, body = ?, date = ?, pinned = ? WHERE id = ?", [
      b.title !== undefined ? String(b.title).trim() : cur.title,
      b.body !== undefined ? String(b.body) : cur.body,
      b.date !== undefined ? (b.date ? String(b.date) : null) : cur.date,
      b.pinned !== undefined ? (b.pinned ? 1 : 0) : cur.pinned,
      b.id,
    ]);
    return resp({ ok: true });
  }
  if (p === "/api/notices/delete" && method === "POST") {
    await run("DELETE FROM notices WHERE id = ?", [b.id]);
    return resp({ ok: true });
  }

  // ---- backup & restore ----
  // Backup = every user-owned data set in one JSON document. Deliberately
  // EXCLUDED: the password hash, login sessions (restoring must never
  // touch how the user signs in). Legal documents are not part of the
  // app (feature dropped by the user), so there is nothing of that kind.
  if (p === "/api/backup" && method === "GET") {
    const prof = (await one("SELECT name, mobile, role, photo FROM profile WHERE id = 1")) as any;
    const a = await getAuth();
    return resp({
      app: "office-daily-work-dashboard",
      version: 1,
      exportedAt: new Date().toISOString(),
      departments: await all("SELECT * FROM departments ORDER BY sort, id"),
      meetings: await all("SELECT * FROM meetings ORDER BY year, month, dept_id"),
      todos: await all("SELECT * FROM todos ORDER BY id"),
      legal: await all("SELECT * FROM legal_cards ORDER BY id"),
      diary: await all("SELECT * FROM legal_diary ORDER BY id"),
      notices: await all("SELECT * FROM notices ORDER BY id"),
      profile: { ...prof, username: a.username || "" },
    });
  }
  if (p === "/api/restore" && method === "POST") {
    const isArr = (v: unknown) => Array.isArray(v);
    if (!b || typeof b !== "object" || !isArr(b.departments) || !isArr(b.meetings) ||
        !isArr(b.todos) || !isArr(b.legal) || !isArr(b.notices)) {
      return resp({ ok: false, error: "bad_backup" }, 400);
    }
    const stmts: { sql: string; args: unknown[] }[] = [
      { sql: "DELETE FROM meetings", args: [] },
      { sql: "DELETE FROM departments", args: [] },
      { sql: "DELETE FROM todos", args: [] },
      { sql: "DELETE FROM legal_cards", args: [] },
      { sql: "DELETE FROM legal_diary", args: [] },
      { sql: "DELETE FROM notices", args: [] },
    ];
    // legal_diary is optional in the file: backups exported before the
    // Case Diary feature existed simply have no diary section.
    const diaryRows = Array.isArray(b.diary) ? b.diary : [];
    for (const d of b.departments) stmts.push({ sql: "INSERT INTO departments (id, name, sort, contact_name, contact_phone, contact_email) VALUES (?, ?, ?, ?, ?, ?)", args: [d.id, String(d.name ?? ""), Number(d.sort) || 0, d.contact_name ?? null, d.contact_phone ?? null, d.contact_email ?? null] });
    for (const m of b.meetings) stmts.push({ sql: "INSERT INTO meetings (dept_id, year, month, done, date, notes, minutes) VALUES (?, ?, ?, ?, ?, ?, ?)", args: [m.dept_id, m.year, m.month, m.done ? 1 : 0, m.date ?? null, String(m.notes ?? ""), m.minutes ?? null] });
    for (const e of diaryRows) stmts.push({ sql: "INSERT INTO legal_diary (id, card_id, date, note, advocate, created_at) VALUES (?, ?, ?, ?, ?, ?)", args: [e.id, e.card_id, e.date ?? null, String(e.note ?? ""), String(e.advocate ?? ""), Number(e.created_at) || Date.now()] });
    for (const td of b.todos) stmts.push({ sql: "INSERT INTO todos (id, text, done, created_at, due_date) VALUES (?, ?, ?, ?, ?)", args: [td.id, String(td.text ?? ""), td.done ? 1 : 0, Number(td.created_at) || Date.now(), td.due_date ?? null] });
    for (const c of b.legal) stmts.push({ sql: "INSERT INTO legal_cards (id, name, url, last_hearing, next_hearing, last_result, checked_at, urgent) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", args: [c.id, String(c.name ?? ""), String(c.url ?? ""), c.last_hearing ?? null, c.next_hearing ?? null, c.last_result ?? null, c.checked_at ?? null, c.urgent ? 1 : 0] });
    for (const n of b.notices) stmts.push({ sql: "INSERT INTO notices (id, title, body, date, pinned, created_at) VALUES (?, ?, ?, ?, ?, ?)", args: [n.id, String(n.title ?? ""), String(n.body ?? ""), n.date ?? null, n.pinned ? 1 : 0, Number(n.created_at) || Date.now()] });
    await db.batch(stmts as any, "write");
    if (b.profile && typeof b.profile === "object") {
      await run("UPDATE profile SET name = ?, mobile = ?, role = ?, photo = ? WHERE id = 1", [
        String(b.profile.name ?? ""), String(b.profile.mobile ?? ""), String(b.profile.role ?? "Admin"),
        b.profile.photo !== undefined ? b.profile.photo : null,
      ]);
      if (b.profile.username !== undefined) {
        await run("UPDATE auth SET username = ? WHERE id = 1", [b.profile.username ? String(b.profile.username) : null]);
      }
    }
    return resp({ ok: true });
  }
  if (p === "/api/legal/refresh" && method === "POST") {
    return resp({ ok: true, results: await refreshLegal(b.id) });
  }

  return resp({ ok: false, error: "not_found" }, 404);
}

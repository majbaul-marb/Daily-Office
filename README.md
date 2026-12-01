# Office Daily Work Dashboard — Standalone

অফিসের দৈনন্দিন কাজের ড্যাশবোর্ডের একটি **standalone সংস্করণ** — Muse artifact-এর
বাইরে, নিজের GitHub repository থেকে **Vercel**-এ চালানোর জন্য তৈরি।
A self-contained copy of the Office Daily Work Dashboard. Primary deploy
target: **Vercel** (serverless API + Turso database). The original
Bun/Docker/Render setup is kept as an alternative.

## কী কী আছে / Features

- **Login gate** — প্রথমবার নিজের Password সেট করতে হয় (server-side salted hash),
  তারপর Password দিয়ে (চাইলে My Profile-এ সেট করা Username দিয়েও) Login।
- **Dashboard** — Monthly Meeting ও Legal module card, ডান পাশে server-saved **To-Do List**।
- **Monthly Meeting** — 13টি Department, Done/Pending, মাস/বছর বাছাই,
  বছরের মাসভিত্তিক সারসংক্ষেপ, Export: Excel, CSV, PNG, JPG ও glossy **Poster PNG**।
- **Legal** — মামলার কার্ড (51/2025 seed); Last/Upcoming Hearing ও Last Hearing-এর
  Result system নিজে Supreme Court-এর case history page থেকে সংগ্রহ করে
  (24 ঘণ্টা পুরোনো হলে auto-refresh + manual button)।
- **My Profile / Settings** — ছবি, নাম, Username, মোবাইল; Light/Dark ও
  accent colour (Teal / Royal Purple / Ocean Blue / Sunset Orange); BEN/Eng ভাষা।

> ⚠️ Seed data শুধু 13টি Department আর Legal card 51/2025। Muse artifact-এর
> ভেতরের live data (To-Do, Profile, meeting records) এখানে আসে না — নতুন
> deployment খালি অবস্থা থেকে শুরু হবে।

## কীভাবে চলে / How it works on Vercel

Vercel serverless — কোনো সবসময়-চলা server বা local disk নেই, তাই:

- **API:** `api/index.ts` একটি Vercel Serverless Function (Node runtime);
  `vercel.json`-এর rewrite সব `/api/*` request সেখানে পাঠায়। আসল logic
  `api/_lib.ts`-এ — Bun সংস্করণের (`server/index.ts`) হুবহু port।
- **Database:** [Turso](https://turso.tech) (libSQL) — `@libsql/client` দিয়ে।
  Data Turso-তেই স্থায়ী থাকে, Vercel function restart হলেও মুছে যায় না।
- **Static site:** `public/` (index.html + logo.png) Vercel static হিসেবে serve করে।
- **Password hash:** Vercel path-এ `node:crypto` scrypt (Bun.password সেখানে নেই)।
  তাই Bun সংস্করণের database Vercel-এ নেওয়া যায় না — Vercel-এ প্রথমবার
  খুললে আবার Password setup করতে হবে (একবারই)।

Environment variables (Vercel-এ set করতে হয়):

| Variable            | কাজ |
|---------------------|-----|
| `TURSO_DATABASE_URL`  | Turso database-এর URL (`libsql://…turso.io`) |
| `TURSO_AUTH_TOKEN`    | Turso database token |

এই দুটি না থাকলে (local test-এ) API নিজে থেকে local `file:./data/…` libSQL
database ব্যবহার করে।

## Vercel-এ Deploy / Deploy on Vercel

### ধাপ ১ — Turso database বানানো (free)

1. [turso.tech](https://turso.tech) → **Sign in with GitHub** দিয়ে login করুন।
2. **Create Database** → একটা নাম দিন (যেমন `office-dashboard`) → Create।
3. Database-এর পেজ থেকে **Connect** / details অংশে দুটি জিনিস নিন:
   - **Database URL** (`libsql://office-dashboard-….turso.io`)
   - **Create Token** চেপে একটি **Auth Token** বানিয়ে copy করুন।
   (CLI দিয়েও করা যায়: `turso db create office-dashboard`,
   `turso db show --url office-dashboard`, `turso db tokens create office-dashboard`।)

### ধাপ ২ — GitHub-এ code তোলা

নিচের "GitHub-এ তোলা" অংশ দেখুন (repository `majbaul-marb/office-daily-work-dashboard`)।

### ধাপ ৩ — Vercel-এ Import

1. [vercel.com](https://vercel.com) → GitHub দিয়ে login → **Add New → Project**।
2. নিজের `office-daily-work-dashboard` repository-টি **Import** করুন।
3. Framework Preset: **Other** (কিছু বদলাতে হবে না — `vercel.json` সব বলে দেয়)।
4. **Environment Variables**-এ যোগ করুন:
   - `TURSO_DATABASE_URL` = ধাপ ১-এর URL
   - `TURSO_AUTH_TOKEN` = ধাপ ১-এর token
5. **Deploy** চাপুন। এক-দুই মিনিটে live URL পেয়ে যাবেন
   (`https://office-daily-work-dashboard-….vercel.app`)।

### ধাপ ৪ — প্রথম ব্যবহার

Live site খুললে Password setup screen আসবে — নিজের Password সেট করে নিন।
তারপর থেকে Username + Password বা শুধু Password দিয়ে Login করা যাবে,
আর সব data (To-Do, Profile, meeting records) Turso database-এ স্থায়ী থাকবে।

> 💰 Free tier-ই যথেষ্ট: Vercel Hobby + Turso-এর free plan দিয়ে এই app
> স্বাচ্ছন্দ্যে চলে; data স্থায়িত্বের জন্য কোনো paid disk লাগে না (Render-এর
> মতো নয়) — data থাকে Turso-তে, Vercel-এর বাইরে।

## Local-এ চালানো / Run locally

**Vercel path-টা local-এ পরীক্ষা (Node ≥ 22.6):**

```bash
npm install
npm run dev:vercel   # http://localhost:3100 — api/index.ts + public/, local file DB
```

(Turso ব্যবহার করে local-এ চালাতে চাইলে `TURSO_DATABASE_URL` ও
`TURSO_AUTH_TOKEN` env দিয়ে একই command চালান।)

**আগের Bun সংস্করণ (Docker/Render path):**

```bash
bun install
bun run start        # http://localhost:3000
```

| Variable   | Default            | কাজ |
|------------|--------------------|-----|
| `PORT`     | `3000`             | Bun server কোন port-এ চলবে |
| `DATA_DIR` | `./data` (project) | Bun সংস্করণের SQLite file কোথায় থাকবে |

## GitHub-এ তোলা / Push to GitHub

```bash
cd office-dashboard-standalone
git init
git add .
git commit -m "Office Daily Work Dashboard (standalone)"
git branch -M main
git remote add origin https://github.com/<your-username>/<repo-name>.git
git push -u origin main
```

(`data/`, `node_modules/` ও `*.db` `.gitignore`-এ আছে — database কখনো
GitHub-এ যাবে না। Turso-র token-ও GitHub-এ নয়, শুধু Vercel-এর
Environment Variables-এ থাকবে।)

## বিকল্প: Render-এ Deploy / Alternative: Render

আগের setup অপরিবর্তিত আছে (`Dockerfile` + `render.yaml`, Bun + local
SQLite file)। Render Dashboard → **New → Web Service** → GitHub repository
select করুন; `DATA_DIR=/var/data` দিয়ে একটি **Persistent Disk** (1 GB,
mount `/var/data`) যোগ করুন — Disk ছাড়া Render-এর filesystem ephemeral,
restart হলেই data মুছে যাবে। Persistent Disk পেতে paid plan (Starter)
লাগে। এই কারণেই Vercel + Turso এখন প্রধান পথ।

## Project structure

```
api/index.ts      Vercel Serverless Function entry (Node) — সব /api/* এখানে আসে
api/_lib.ts       API-এর আসল logic (auth, departments, meetings, todos, legal,
                  hearing collection) — @libsql/client (Turso) দিয়ে
vercel.json       Vercel routes: /api/* → api/index.ts, function timeout 30s
public/index.html Single-page client (Dashboard / Meeting / Legal / Profile / Settings)
public/logo.png   BIOPHARMA LIMITED logo (exports-এ ব্যবহৃত হয়)
scripts/dev-local.ts  Local harness — Vercel path local-এ চালিয়ে পরীক্ষার জন্য
server/index.ts   আগের Bun HTTP server (Docker/Render বিকল্পের জন্য রাখা)
Dockerfile        oven/bun image (Render বিকল্প)
render.yaml       Render blueprint (বিকল্প)
data/             Runtime-এ তৈরি হয় — local DB এখানে থাকে (git-এ যায় না)
```

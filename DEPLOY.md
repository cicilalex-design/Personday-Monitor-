# Personday Monitor — Deploy Guide

Single-login auth + secure admin account management on Vercel, backed by Supabase.

## What's in this folder

| File | Purpose |
|------|---------|
| `index.html` | Single-page app. Split-screen login/setup screen, admin dashboard with managed-user table (Edit / Reset password / Activate-Deactivate / Delete), and all auth wiring. Inline `<script>` blocks only — no external assets. |
| `vercel.json` | SPA rewrite: every route except `/api/*` → `/index.html`. |
| `package.json` | `{ "type": "module" }` so the serverless functions can use ES module syntax. |
| `api/auth/bootstrap.js` | **First-admin bootstrap** — creates the initial administrator (Supabase Auth + `user_profiles`), guarded by `has_administrator()` + a UNIQUE `username_key` constraint (no stuck-lock risk). |
| `api/auth/login.js` | Username/password login for admins **and** users. Resolves username → email server-side (no enumeration), returns a real Supabase session. |
| `api/auth/change-password.js` | Self-service password change — verifies the current password, updates via Admin API, clears `must_change_password`. |
| `api/auth/verify-password.js` | Verifies the current password (used by the admin "change username" form). |
| `api/admin/users.js` | **Admin-gated user management** — GET list / POST create (returns a temporary password) / POST reset-password / PATCH / DELETE. Every call verifies the caller is an authenticated administrator. |
| `supabase-data-layer.js` | Reference copy of the data layer (inlined into `index.html`; not required at runtime but kept for reference). |

## Prerequisites (already done on your Vercel project)

- Vercel project `persondaymonitor` (prod: `persondaymonitor.vercel.app`)
- Supabase project `rotwavgqlnrpaxxxwjtb` (region `ap-northeast-1`)
- Env vars already set via the Supabase–Vercel integration:
  `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`,
  `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_PROJECT_REF`, `SUPABASE_JWT_SECRET`, `POSTGRES_*`
- Migration `002_auth_login.sql` applied live: `user_profiles` table, `app_meta` table,
  RPCs `resolve_login` / `claim_bootstrap` / `release_bootstrap` (service-role-only;
  anon/authenticated cannot execute them).

## Deploy — two ways

### Option A: Upload the prepared zip (fastest, no git needed)

A ready-to-deploy archive is at: **`/home/user/personday-monitor-deploy.zip`**
(contains `personday-monitor-supabase/` with all files above, `.git` excluded).

**Via Vercel dashboard:**
1. Open https://vercel.com/dashboard → your `persondaymonitor` project.
2. Click **"Deploy"** (or the **Production** deployment → **Redeploy**).
3. At the "Import a Git Repository" screen, click **"Skip and continue with manual deploy"** (or choose **"Drag and drop"** / **"Import an existing project"**).
4. Drag in `personday-monitor-deploy.zip` (or the folder `personday-monitor-supabase/`).
5. Confirm the root directory is the project folder and the build settings show no framework
   (static). Vercel should auto-detect it as a static site with serverless functions.
6. Click **Deploy**. Wait for it to reach **READY**.

> If Vercel asks for a build command, leave it empty — this is a static `index.html` +
> serverless functions; there is no build step.

**Via Vercel CLI (if installed):**
```bash
cd personday-monitor-supabase
vercel deploy --prod
# (when prompted, confirm the project = persondaymonitor and target = Production)
```

### Option B: Git push (the project's linked repo)

Your Vercel project is connected to **https://github.com/cicilalex-design/Personday-Monitor-**
(branch `main`). Replace the repo contents with this folder:

1. Push all files to `main` (replace `index.html`, `vercel.json`, `package.json`;
   add the `api/auth/*.js` and `api/admin/users.js` files; delete the old `api/admin-users.js`).
2. Vercel auto-deploys on push to `main`.

**Quick GitHub web UI:** upload/replace each file, then Commit changes.

## After deploying

1. Open **https://persondaymonitor.vercel.app**
2. **First run:** the **"Create the first administrator"** form appears (no admin exists yet).
   Enter full name, username, email, password (6+ chars). This calls `/api/auth/bootstrap`.
3. You'll be signed in and prompted to **change the temporary password** (must be 8+ chars,
   letters + numbers) via `/api/auth/change-password`.
4. The **Admin dashboard** opens with the managed-user table. Use it to create users,
   reset passwords (a temporary password is shown once), activate/deactivate, and delete.

## Security notes

- `service_role` key is **server-side only** — used exclusively inside the `/api/*`
  serverless functions, never in the browser.
- The browser only holds `SUPABASE_URL` + the anon/publishable key.
- Username → email resolution happens server-side (`resolve_login` RPC), so the email
  mapping is never exposed to the browser (prevents username enumeration).
- All data access is enforced at the database level via RLS, not just in JS.
- Passwords are stored by Supabase Auth (bcrypt), never in application tables.

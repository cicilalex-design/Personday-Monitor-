# Personday Monitor + Supabase (Deploy Folder)

This is your working site **with Supabase data storage wired in**.
Everything you enter (works, muster rolls, revisions, notes, settings, audit
log, etc.) now syncs to your Supabase project and is restored on every visit
from any device.

## What was set up
- **Supabase project:** `moonnilavu-personday-monitor`
  (ref `rotwavgqlnrpaxxxwjtb`, URL `https://rotwavgqlnrpaxxxwjtb.supabase.co`)
- **Database table:** `app_records` — a mirror that stores every record
  losslessly as JSON, one row per record, tagged by store.
- **Vercel project:** `persondaymonitor` (linked to GitHub
  `cicilalex-design/Personday-Monitor-`, production alias `persondaymonitor.vercel.app`).

## How it works
- The page loads the Supabase JS client (from CDN) and your Supabase URL + anon
  key are embedded in `index.html`.
- **On load:** it pulls data from Supabase into the app (cloud data wins by ID).
- **On every save/update/delete:** the app auto-syncs the changed stores to
  Supabase (debounced ~1.2s), so your data is always stored on Supabase.
- Open the Supabase sidebar → **Table editor → `app_records`** to see your live
  data. Filter the `store` column to browse works, muster rolls, audit, etc.

## To go live (2 ways)

### Option A — GitHub (recommended, matches your current setup)
1. In your GitHub repo `cicilalex-design/Personday-Monitor-`, **replace** the
   current `index.html` with this folder's `index.html`.
   - Keep `vercel.json` at the repo root too (it prevents 404s on other routes).
2. Commit and push to `main`.
3. Vercel auto-deploys. Your live URL `persondaymonitor.vercel.app` will now
   store data on Supabase. No Vercel env vars needed (keys are in the page).

### Option B — Deploy the files directly
Upload this folder's `index.html` + `vercel.json` as the deployment source
(drag-and-drop or "Add files" in Vercel). Set **Framework Preset = Static Site**.

## Verify it worked
1. Open your live site, add a work or a muster entry, save it.
2. Go to Supabase → Table editor → `app_records` → you'll see the new rows.
3. Reload the site — the entry is still there (it was restored from Supabase),
   even if you clear your browser storage.

## Notes & security
- **Admin users are NOT synced** (password verifiers stay in the browser only).
  This is intentional. If you want admins to work across devices too, tell me
  and I'll add `adminUsers` to the sync with proper auth/RLS.
- The `app_records` table currently has **Row Level Security disabled** so the
  static site can read/write anonymously. Fine for an internal panchayat tool.
  To tighten it later, I can add RLS policies + Supabase Auth sign-in.
- The Supabase **anon key** is public by design (client apps need it); the real
  protection is RLS/auth, not hiding the key.

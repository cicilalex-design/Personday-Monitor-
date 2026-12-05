// Vercel serverless function: secure FIRST-ADMINISTRATOR bootstrap.
// Creates the initial administrator in Supabase Authentication + user_profiles,
// using the service_role key (server-side only, never in the browser).
//
// One-time guard (robust, no stuck-lock risk):
//   1. has_administrator() — rejects once any administrator exists.
//   2. The UNIQUE constraint on user_profiles.username_key — database-level
//      guard against concurrent duplicate bootstrap (the second insert fails
//      and its orphan auth account is cleaned up).
//   3. app_meta.bootstrap_completed is set as a completion record on success.
// No credentials are hardcoded here; they are supplied by the authenticated
// deployer through the setup form and travel only to this server function.
//
// Env (Supabase–Vercel integration): SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY

const URL = process.env.SUPABASE_URL;
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

function headers(extra) {
  return Object.assign(
    {
      apikey: KEY,
      Authorization: `Bearer ${KEY}`,
      'Content-Type': 'application/json',
      'x-client-info': 'personday-monitor-serverless',
    },
    extra || {}
  );
}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function usernameKey(u) {
  return String(u || '').normalize('NFKC').trim().toLocaleLowerCase('en');
}

async function rpc(slug, body) {
  const r = await fetch(`${URL}/rest/v1/rpc/${slug}`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify(body || {}),
  });
  const text = await r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (_) {}
  return { ok: r.ok, status: r.status, data };
}

export default async function handler(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });
  if (!URL || !KEY) return res.status(500).json({ error: 'Supabase server env is not configured.' });

  const { fullName, username, email, password } = req.body || {};
  if (!fullName || !username || !email || !password) {
    return res.status(400).json({ error: 'Full name, username, email and password are required.' });
  }
  const uname = String(username).normalize('NFKC').trim();
  const umail = String(email).trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(umail)) return res.status(400).json({ error: 'Enter a valid email address.' });
  if ([...uname].length < 3 || [...uname].length > 80 || !/^[A-Za-z0-9_.-]+$/.test(uname)) {
    return res.status(400).json({ error: 'Username must be 3–80 characters (letters, numbers, dot, dash, underscore).' });
  }
  if (String(password).length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });
  if (String(fullName).trim().length < 2) return res.status(400).json({ error: 'Enter a full name.' });

  try {
    // 1) Reject if an administrator already exists.
    const hasAdmin = await rpc('has_administrator', {});
    if (hasAdmin.ok && hasAdmin.data === true) {
      return res.status(409).json({ error: 'An administrator is already configured. Sign in instead.' });
    }

    // 2) Create the Supabase Auth account (admin API on this gateway).
    const createRes = await fetch(`${URL}/auth/v1/admin/users`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ email: umail, password: String(password), email_confirm: true }),
    });
    const createText = await createRes.text();
    if (!createRes.ok) {
      return res.status(createRes.status).json({ error: `Could not create the administrator account: ${createText}` });
    }
    const authUser = JSON.parse(createText);
    const authId = authUser.id;

    // 3) Insert the administrator profile. The UNIQUE username_key constraint
    //    is the database-level guard against concurrent duplicate bootstrap.
    const profRes = await fetch(`${URL}/rest/v1/user_profiles`, {
      method: 'POST',
      headers: headers({ Prefer: 'return=representation' }),
      body: JSON.stringify({
        auth_id: authId,
        full_name: String(fullName).trim(),
        username: uname,
        username_key: usernameKey(uname),
        email: umail,
        role: 'administrator',
        active: true,
        must_change_password: true,
      }),
    });
    const profText = await profRes.text();
    if (!profRes.ok) {
      // Concurrent duplicate or other failure: clean up the orphan auth account.
      await fetch(`${URL}/auth/v1/admin/users/${authId}`, { method: 'DELETE', headers: headers() }).catch(() => {});
      return res.status(profRes.status).json({ error: `Profile creation failed: ${profText}` });
    }
    const profile = JSON.parse(profText)[0];

    // 4) Record completion (idempotent).
    await rpc('claim_bootstrap', {});

    return res.status(201).json({
      authId,
      profile,
      message: 'Administrator account created. You must change the temporary password before continuing.',
    });
  } catch (err) {
    return res.status(500).json({ error: String(err && err.message ? err.message : err) });
  }
}

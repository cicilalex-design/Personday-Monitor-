// Vercel serverless function: secure self-service password change.
// Verifies the CURRENT password server-side (via Supabase's token endpoint),
// updates the password through the Admin API, and clears the
// must_change_password flag. Used both for the admin's permanent-password
// change and for a user's first-login temporary-password change.
//
// The caller must be authenticated: the frontend sends its access_token in the
// Authorization header. The caller may only change their OWN password.
//
// Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY

const URL = process.env.SUPABASE_URL;
const SR_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const ANON_KEY = process.env.SUPABASE_ANON_KEY || SR_KEY;

function srHeaders(extra) {
  return Object.assign(
    { apikey: SR_KEY, Authorization: `Bearer ${SR_KEY}`, 'Content-Type': 'application/json', 'x-client-info': 'personday-monitor-serverless' },
    extra || {}
  );
}
function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

function isStrong(pw) {
  const s = String(pw || '');
  return s.length >= 8 && /[A-Za-z]/.test(s) && /[0-9]/.test(s);
}

export default async function handler(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });
  if (!URL || !SR_KEY) return res.status(500).json({ error: 'Supabase server env is not configured.' });

  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Authentication required.' });

  const { currentPassword, newPassword } = req.body || {};
  if (!currentPassword || !newPassword) return res.status(400).json({ error: 'Current and new passwords are required.' });
  if (!isStrong(newPassword)) {
    return res.status(400).json({ error: 'New password must be at least 8 characters and include both letters and numbers.' });
  }

  try {
    // 1) Identify the caller from their access token.
    const meRes = await fetch(`${URL}/auth/v1/user`, { headers: { Authorization: `Bearer ${token}`, apikey: SR_KEY } });
    if (!meRes.ok) return res.status(401).json({ error: 'Session expired or invalid. Please sign in again.' });
    const me = JSON.parse(await meRes.text());
    const uid = me.id;

    // 2) Resolve the caller's email (internal) to verify the current password.
    const profRes = await fetch(`${URL}/rest/v1/user_profiles?auth_id=eq.${encodeURIComponent(uid)}&select=email`, { headers: srHeaders() });
    const profText = await profRes.text();
    const prof = JSON.parse(profText || '[]')[0];
    const email = (prof && prof.email) || me.email;
    if (!email) return res.status(400).json({ error: 'Account email is missing; contact your administrator.' });

    // 3) Verify the current password.
    const tokRes = await fetch(`${URL}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: { apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: String(currentPassword) }),
    });
    if (!tokRes.ok) return res.status(400).json({ error: 'The current password was not recognised.' });

    // 4) Update the password via the Admin API (PUT on this gateway).
    const updRes = await fetch(`${URL}/auth/v1/admin/users/${encodeURIComponent(uid)}`, {
      method: 'PUT',
      headers: srHeaders(),
      body: JSON.stringify({ password: String(newPassword) }),
    });
    if (!updRes.ok) {
      const t = await updRes.text();
      return res.status(updRes.status).json({ error: `Could not update the password: ${t}` });
    }

    // 5) Clear the forced-change flag.
    await fetch(`${URL}/rest/v1/user_profiles?auth_id=eq.${encodeURIComponent(uid)}`, {
      method: 'PATCH',
      headers: srHeaders({ Prefer: 'return=representation' }),
      body: JSON.stringify({ must_change_password: false, password_reset_at: null, updated_at: new Date().toISOString() }),
    }).catch(() => {});

    return res.status(200).json({ ok: true, message: 'Password updated successfully.' });
  } catch (err) {
    return res.status(500).json({ error: String(err && err.message ? err.message : err) });
  }
}

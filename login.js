// Vercel serverless function: username/password login for admins AND users.
// Resolves the username to the linked Supabase Auth account server-side (never
// exposing email mappings or the service_role key to the browser), verifies the
// password via Supabase's token endpoint, and returns a real session so the
// frontend can use supabase.auth.setSession(). Role is then re-read from the
// database under RLS (never trusted from the browser).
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
function anonHeaders(extra) {
  return Object.assign(
    { apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}`, 'Content-Type': 'application/json', 'x-client-info': 'personday-monitor-serverless' },
    extra || {}
  );
}
function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

export default async function handler(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });
  if (!URL || !SR_KEY) return res.status(500).json({ error: 'Supabase server env is not configured.' });

  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'Username and password are required.' });

  const GENERIC = 'Invalid username or password.';
  try {
    // 1) Resolve username -> account (service_role only; no enumeration from browser).
    const resolveRes = await fetch(`${URL}/rest/v1/rpc/resolve_login`, {
      method: 'POST',
      headers: srHeaders(),
      body: JSON.stringify({ p_username: String(username) }),
    });
    const resolveText = await resolveRes.text();
    if (!resolveRes.ok) return res.status(401).json({ error: GENERIC });
    const rows = JSON.parse(resolveText || '[]');
    const acct = rows && rows[0];

    if (!acct) return res.status(401).json({ error: GENERIC });

    // 2) Block inactive accounts.
    if (acct.active === false) {
      return res.status(403).json({ error: 'This account has been deactivated. Contact your administrator.' });
    }

    // 3) Verify the password via Supabase's password grant and obtain a session.
    //    This gateway expects grant_type in the query string, not the body.
    const tokenRes = await fetch(`${URL}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: anonHeaders(),
      body: JSON.stringify({ email: acct.email, password: String(password) }),
    });
    const tokenText = await tokenRes.text();
    if (!tokenRes.ok) return res.status(401).json({ error: GENERIC });
    const session = JSON.parse(tokenText);

    // 4) Return the session + minimal flags. Role is re-verified by the
    //    frontend via an RLS-protected read of user_profiles (not trusted here).
    return res.status(200).json({
      session: {
        access_token: session.access_token,
        refresh_token: session.refresh_token,
        expires_in: session.expires_in,
        expires_at: session.expires_at,
        token_type: session.token_type || 'bearer',
        user: session.user || null,
      },
      authId: acct.auth_id,
      username: acct.username,
      fullName: acct.full_name,
      mustChangePassword: acct.must_change_password === true,
    });
  } catch (err) {
    return res.status(500).json({ error: String(err && err.message ? err.message : err) });
  }
}

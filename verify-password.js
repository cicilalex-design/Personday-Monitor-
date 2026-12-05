// Vercel serverless function: verify the caller's CURRENT password.
// Used by the admin "change username" form to confirm the current password
// before allowing the username to change. The caller is identified from the
// Authorization bearer token; the account email is resolved server-side (from
// user_profiles) so it is never exposed to the browser.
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

export default async function handler(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });
  if (!URL || !SR_KEY) return res.status(500).json({ error: 'Supabase server env is not configured.' });

  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Authentication required.' });

  const { password } = req.body || {};
  if (!password) return res.status(400).json({ error: 'Password is required.' });

  try {
    const meRes = await fetch(`${URL}/auth/v1/user`, { headers: { Authorization: `Bearer ${token}`, apikey: SR_KEY } });
    if (!meRes.ok) return res.status(401).json({ error: 'Session expired or invalid. Please sign in again.' });
    const me = JSON.parse(await meRes.text());
    const uid = me.id;

    const profRes = await fetch(`${URL}/rest/v1/user_profiles?auth_id=eq.${encodeURIComponent(uid)}&select=email`, { headers: srHeaders() });
    const prof = JSON.parse((await profRes.text()) || '[]')[0];
    const email = (prof && prof.email) || me.email;
    if (!email) return res.status(400).json({ error: 'Account email is missing; contact your administrator.' });

    const tokRes = await fetch(`${URL}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: { apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: String(password) }),
    });
    if (!tokRes.ok) return res.status(400).json({ error: 'The current password was not recognised.' });
    return res.status(200).json({ ok: true });
  } catch (err) {
    return res.status(500).json({ error: String(err && err.message ? err.message : err) });
  }
}

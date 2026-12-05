// Vercel serverless function: secure administrator user management.
// Every operation verifies the caller is an authenticated ADMINISTRATOR before
// acting. Uses the service_role key server-side only. Passwords are managed by
// Supabase Auth (never stored in the profile table). Temporary passwords are
// returned for one-time display (no email service is configured, so credentials
// are shown to the administrator to share manually — never claimed as emailed).
//
// Operations:
//   POST  { action:'create',  fullName, username, email, password?, role? }
//   POST  { action:'reset-password', authId }
//   PATCH { authId, fullName?, username?, active?, role? }
//   DELETE { authId }
//   GET   (list users with must_change_password / password_reset_at)
//
// Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY

import { randomBytes } from 'crypto';

const URL = process.env.SUPABASE_URL;
const SR_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

function headers(extra) {
  return Object.assign(
    { apikey: SR_KEY, Authorization: `Bearer ${SR_KEY}`, 'Content-Type': 'application/json', 'x-client-info': 'personday-monitor-serverless' },
    extra || {}
  );
}
function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, PATCH, DELETE, GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}
function usernameKey(u) {
  return String(u || '').normalize('NFKC').trim().toLocaleLowerCase('en');
}

// Generate a readable temporary password (letters + digits, ~10 chars).
function genTempPassword() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = randomBytes(10);
  let out = '';
  for (let i = 0; i < 10; i++) out += chars[bytes[i] % chars.length];
  return out;
}

// Verify the caller (Authorization: Bearer <admin access_token>) is an administrator.
async function verifyAdmin(req) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!token) return { ok: false, status: 401, error: 'Authentication required.' };
  const meRes = await fetch(`${URL}/auth/v1/user`, { headers: { Authorization: `Bearer ${token}`, apikey: SR_KEY } });
  if (!meRes.ok) return { ok: false, status: 401, error: 'Session expired or invalid. Please sign in again.' };
  const me = JSON.parse(await meRes.text());
  const uid = me.id;
  const profRes = await fetch(`${URL}/rest/v1/user_profiles?auth_id=eq.${encodeURIComponent(uid)}&select=role,active`, { headers: headers() });
  const prof = JSON.parse(await profRes.text() || '[]')[0];
  if (!prof || prof.role !== 'administrator' || prof.active !== true) {
    return { ok: false, status: 403, error: 'Administrator access is required.' };
  }
  return { ok: true, uid };
}

export default async function handler(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (!URL || !SR_KEY) return res.status(500).json({ error: 'Supabase server env is not configured.' });

  // GET: list users (admin only)
  if (req.method === 'GET') {
    const v = await verifyAdmin(req);
    if (!v.ok) return res.status(v.status).json({ error: v.error });
    const r = await fetch(`${URL}/rest/v1/user_profiles?select=id,auth_id,full_name,username,username_key,role,active,email,must_change_password,password_reset_at,created_at&order=created_at`, { headers: headers() });
    const rows = JSON.parse(await r.text() || '[]');
    return res.status(200).json({ users: rows });
  }

  const admin = await verifyAdmin(req);
  if (!admin.ok) return res.status(admin.status).json({ error: admin.error });

  try {
    // ---- CREATE a user ----
    if (req.method === 'POST') {
      const body = req.body || {};
      const action = body.action || 'create';

      if (action === 'create') {
        const { fullName, username, email, password, role } = body;
        if (!fullName || !username || !email) return res.status(400).json({ error: 'Full name, username and email are required.' });
        const uname = String(username).normalize('NFKC').trim();
        const umail = String(email).trim().toLowerCase();
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(umail)) return res.status(400).json({ error: 'Enter a valid email address.' });
        if ([...uname].length < 3 || [...uname].length > 80 || !/^[A-Za-z0-9_.-]+$/.test(uname)) {
          return res.status(400).json({ error: 'Username must be 3–80 characters (letters, numbers, dot, dash, underscore).' });
        }
        const finalRole = role === 'administrator' ? 'administrator' : 'user';
        const tempPassword = password && String(password).length >= 6 ? String(password) : genTempPassword();

        // Reject duplicate username up front (DB unique index is the final guard).
        const dupRes = await fetch(`${URL}/rest/v1/user_profiles?username_key=eq.${encodeURIComponent(usernameKey(uname))}&select=id`, { headers: headers() });
        const dupRows = JSON.parse(await dupRes.text() || '[]');
        if (dupRows.length) return res.status(409).json({ error: 'That username is already in use.' });

        // Create the auth account (admin API on this gateway).
        const createRes = await fetch(`${URL}/auth/v1/admin/users`, {
          method: 'POST', headers: headers(),
          body: JSON.stringify({ email: umail, password: tempPassword, email_confirm: true }),
        });
        const createText = await createRes.text();
        if (!createRes.ok) return res.status(createRes.status).json({ error: `Could not create the account: ${createText}` });
        const authUser = JSON.parse(createText);
        const authId = authUser.id;

        // Insert the profile.
        const profRes = await fetch(`${URL}/rest/v1/user_profiles`, {
          method: 'POST', headers: headers({ Prefer: 'return=representation' }),
          body: JSON.stringify({
            auth_id: authId, full_name: String(fullName).trim(), username: uname,
            username_key: usernameKey(uname), email: umail, role: finalRole,
            active: true, must_change_password: true,
          }),
        });
        const profText = await profRes.text();
        if (!profRes.ok) {
          await fetch(`${URL}/auth/v1/admin/users/${authId}`, { method: 'DELETE', headers: headers() }).catch(() => {});
          return res.status(profRes.status).json({ error: `Profile creation failed: ${profText}` });
        }
        const profile = JSON.parse(profText)[0];
        return res.status(201).json({
          authId, profile,
          temporaryPassword: tempPassword,
          message: 'User account created. Share the temporary password securely; the user must change it at first login.',
        });
      }

      if (action === 'reset-password') {
        const { authId } = body;
        if (!authId) return res.status(400).json({ error: 'authId is required.' });
        const tempPassword = genTempPassword();
        const updRes = await fetch(`${URL}/auth/v1/admin/users/${encodeURIComponent(authId)}`, {
          method: 'PUT', headers: headers(), body: JSON.stringify({ password: tempPassword }),
        });
        if (!updRes.ok) { const t = await updRes.text(); return res.status(updRes.status).json({ error: `Could not reset password: ${t}` }); }
        await fetch(`${URL}/rest/v1/user_profiles?auth_id=eq.${encodeURIComponent(authId)}`, {
          method: 'PATCH', headers: headers({ Prefer: 'return=representation' }),
          body: JSON.stringify({ must_change_password: true, password_reset_at: new Date().toISOString(), updated_at: new Date().toISOString() }),
        }).catch(() => {});
        return res.status(200).json({ temporaryPassword: tempPassword, message: 'Password reset. Share the new temporary password securely.' });
      }

      return res.status(400).json({ error: 'Unknown action.' });
    }

    // ---- UPDATE a user ----
    if (req.method === 'PATCH') {
      const { authId, fullName, username, active, role } = req.body || {};
      if (!authId) return res.status(400).json({ error: 'authId is required.' });
      const patch = { updated_at: new Date().toISOString() };
      if (fullName) patch.full_name = String(fullName).trim();
      if (username) { patch.username = String(username).normalize('NFKC').trim(); patch.username_key = usernameKey(username); }
      if (typeof active === 'boolean') patch.active = active;
      if (role) patch.role = role === 'administrator' ? 'administrator' : 'user';

      const r = await fetch(`${URL}/rest/v1/user_profiles?auth_id=eq.${encodeURIComponent(authId)}`, {
        method: 'PATCH', headers: headers({ Prefer: 'return=representation' }), body: JSON.stringify(patch),
      });
      if (!r.ok) { const t = await r.text(); return res.status(r.status).json({ error: `Update failed: ${t}` }); }
      const profile = JSON.parse(await r.text())[0];

      // Deactivating an account blocks sign-in at the auth layer (PUT on this gateway).
      if (patch.active === false) {
        await fetch(`${URL}/auth/v1/admin/users/${encodeURIComponent(authId)}`, { method: 'PUT', headers: headers(), body: JSON.stringify({ ban_duration: '1d' }) }).catch(() => {});
      } else if (patch.active === true) {
        await fetch(`${URL}/auth/v1/admin/users/${encodeURIComponent(authId)}`, { method: 'PUT', headers: headers(), body: JSON.stringify({ ban_duration: '0s' }) }).catch(() => {});
      }
      return res.status(200).json({ profile });
    }

    // ---- DELETE a user ----
    if (req.method === 'DELETE') {
      const { authId } = req.body || {};
      if (!authId) return res.status(400).json({ error: 'authId is required.' });
      if (authId === admin.uid) return res.status(400).json({ error: 'You cannot delete your own account while signed in.' });
      const r = await fetch(`${URL}/auth/v1/admin/users/${encodeURIComponent(authId)}`, { method: 'DELETE', headers: headers() });
      if (!r.ok) { const t = await r.text(); return res.status(r.status).json({ error: `Delete failed: ${t}` }); }
      return res.status(200).json({ ok: true, authId });
    }

    return res.status(405).json({ error: 'Method not allowed.' });
  } catch (err) {
    return res.status(500).json({ error: String(err && err.message ? err.message : err) });
  }
}

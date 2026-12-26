// Topset accounts: Google or email and password sign-in, plus one saved copy of each person's workout log.
// The log is an opaque string (the app gzips it); `rev` stops two phones overwriting each other.
//
// Env (optional; without them the app hides "Forgot password"):
//   MAIL_SCRIPT_URL, MAIL_SCRIPT_SECRET   Gmail relay, the same one Splitly uses
'use strict';
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const scrypt = promisify(crypto.scrypt);

const SESSION_DAYS = 365;
const CODE_MS = 15 * 60e3;
const CODE_TRIES = 5;
const MAX_DATA = 4 * 1024 * 1024;
const USE_GOOGLE = 'That account uses Google. Tap Continue with Google.';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const TABLES = [
  `CREATE TABLE IF NOT EXISTS topset_users (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     email TEXT UNIQUE NOT NULL,
     password TEXT NOT NULL,   -- '' when the account only signs in with Google
     created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS topset_sessions (
     token_hash TEXT PRIMARY KEY,
     user_id INTEGER NOT NULL,
     expires_at INTEGER NOT NULL)`,
  'CREATE INDEX IF NOT EXISTS topset_sessions_user ON topset_sessions (user_id)',
  `CREATE TABLE IF NOT EXISTS topset_codes (
     user_id INTEGER PRIMARY KEY,
     code_hash TEXT NOT NULL,
     tries INTEGER NOT NULL DEFAULT 0,
     expires_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS topset_logs (
     user_id INTEGER PRIMARY KEY,
     rev INTEGER NOT NULL,
     data TEXT NOT NULL,
     updated_at INTEGER NOT NULL)`,
];

/** Changes to tables that already exist. Safe to run on every start. */
async function migrate({ db, q }) {
  const columns = await q("SELECT name FROM pragma_table_info('topset_users')");
  if (!columns.some((c) => c.name === 'google_sub')) await db.execute('ALTER TABLE topset_users ADD COLUMN google_sub TEXT');
  await db.execute('CREATE UNIQUE INDEX IF NOT EXISTS topset_users_google ON topset_users (google_sub)');
}

function register({ route, db, q, httpError, rateLimit, sha256, verifyGoogleIdToken }) {
  const { MAIL_SCRIPT_URL = '', MAIL_SCRIPT_SECRET = '' } = process.env;
  const canMail = !!(MAIL_SCRIPT_URL && MAIL_SCRIPT_SECRET);

  // Render sits behind a proxy, so the socket address is the same for everyone.
  const ip = (req) => req.headers['cf-connecting-ip'] || (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;

  async function hash(pw, salt = crypto.randomBytes(16)) {
    return `${salt.toString('hex')}$${(await scrypt(pw, salt, 64)).toString('hex')}`;
  }
  async function matches(pw, stored) {
    if (!stored) { await scrypt(pw, 'timing-pad', 64); return false; }
    const calc = await hash(pw, Buffer.from(stored.split('$')[0], 'hex'));
    return crypto.timingSafeEqual(Buffer.from(calc), Buffer.from(stored));
  }
  function readEmail(v) {
    const email = String(v ?? '').trim().toLowerCase();
    if (email.length > 200 || !EMAIL_RE.test(email)) throw httpError(400, 'Enter a valid email address.');
    return email;
  }
  function newPassword(v) {
    const pw = String(v ?? '');
    if (pw.length < 8) throw httpError(400, 'Use at least 8 characters for the password.');
    if (pw.length > 200) throw httpError(400, 'That password is too long.');
    return pw;
  }
  async function startSession(user, google = false) {
    const token = crypto.randomBytes(32).toString('base64url');
    await q('INSERT INTO topset_sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)',
      [sha256(token), user.id, Date.now() + SESSION_DAYS * 864e5]);
    return { token, email: user.email, google };
  }
  const bearer = (req) => (req.headers.authorization || '').match(/^Bearer (\S+)$/)?.[1] || '';
  async function requireUser(req) {
    const [u] = await q(`SELECT u.* FROM topset_sessions s JOIN topset_users u ON u.id = s.user_id
                         WHERE s.token_hash = ? AND s.expires_at > ?`, [sha256(bearer(req)), Date.now()]);
    if (!u) throw httpError(401, 'Sign in again to keep saving your workouts.');
    return u;
  }

  route('GET', '/api/topset/config', async () => ({ reset: canMail }));

  route('POST', '/api/topset/signup', async (req, _m, body) => {
    rateLimit(`topset-auth:${ip(req)}`, 30, 15 * 60e3);
    const email = readEmail(body.email);
    const password = await hash(newPassword(body.password));
    const r = await db.execute({
      sql: 'INSERT INTO topset_users (email, password, created_at) VALUES (?, ?, ?) ON CONFLICT (email) DO NOTHING',
      args: [email, password, Date.now()],
    });
    const [u] = await q('SELECT * FROM topset_users WHERE email = ?', [email]);
    if (!r.rowsAffected) throw httpError(409, u.password ? 'That email already has an account. Sign in instead.' : USE_GOOGLE);
    return startSession(u);
  });

  route('POST', '/api/topset/login', async (req, _m, body) => {
    rateLimit(`topset-auth:${ip(req)}`, 30, 15 * 60e3);
    const email = readEmail(body.email);
    rateLimit(`topset-login:${email}`, 10, 15 * 60e3);
    const [u] = await q('SELECT * FROM topset_users WHERE email = ?', [email]);
    if (u && !u.password) throw httpError(403, USE_GOOGLE);
    if (!(await matches(String(body.password ?? '').slice(0, 200), u?.password))) throw httpError(403, 'Wrong email or password.');
    return startSession(u);
  });

  // Google's `sub` is the account; the email only matters the first time. An address that already has a password account
  // was never checked when it signed up, so a matching email alone must not open it, nor leave its password working.
  route('POST', '/api/topset/google', async (req, _m, body) => {
    rateLimit(`topset-auth:${ip(req)}`, 30, 15 * 60e3);
    const g = await verifyGoogleIdToken(body.idToken);
    const email = readEmail(g.email);
    const find = async () => (await q('SELECT * FROM topset_users WHERE google_sub = ?', [g.sub]))[0];
    let u = await find();
    if (u) return startSession(u, true);

    await q("INSERT INTO topset_users (email, password, google_sub, created_at) VALUES (?, '', ?, ?) ON CONFLICT DO NOTHING", [email, g.sub, Date.now()]);
    u = await find();
    if (u) return startSession(u, true);

    [u] = await q('SELECT * FROM topset_users WHERE email = ?', [email]);
    if (u.google_sub) throw httpError(409, 'That email is already used with a different Google account.');
    const google = email.endsWith('@gmail.com') || !!g.hd; // only then does Google vouch for who has the address today
    if (body.password) {
      rateLimit(`topset-login:${email}`, 10, 15 * 60e3);
      if (!(await matches(String(body.password).slice(0, 200), u.password))) throw httpError(403, 'Wrong password.');
      await q('UPDATE topset_users SET google_sub = ? WHERE id = ? AND google_sub IS NULL', [g.sub, u.id]);
    } else if (body.replace === true && google) {
      await db.batch([
        { sql: "UPDATE topset_users SET google_sub = ?, password = '' WHERE id = ? AND google_sub IS NULL", args: [g.sub, u.id] },
        { sql: 'DELETE FROM topset_codes WHERE user_id = ?', args: [u.id] },
        { sql: 'DELETE FROM topset_sessions WHERE user_id = ?', args: [u.id] },
      ], 'write');
    } else {
      throw httpError(409, 'That email already has a Topset account with a password.', { link: true, canReplace: google });
    }
    u = await find();
    if (!u) throw httpError(409, 'That email is already used with a different Google account.');
    return startSession(u, true);
  });

  route('POST', '/api/topset/logout', async (req) => {
    await q('DELETE FROM topset_sessions WHERE token_hash = ?', [sha256(bearer(req))]);
    return { ok: true };
  });

  route('POST', '/api/topset/forgot', async (req, _m, body) => {
    if (!canMail) throw httpError(404, 'Password reset is not available yet.');
    const email = readEmail(body.email);
    rateLimit(`topset-forgot:${ip(req)}`, 10, 3600e3);
    rateLimit(`topset-forgot:${email}`, 3, 3600e3);
    const [u] = await q('SELECT * FROM topset_users WHERE email = ?', [email]);
    if (u) {
      const code = String(crypto.randomInt(1e6)).padStart(6, '0');
      await q('INSERT OR REPLACE INTO topset_codes (user_id, code_hash, tries, expires_at) VALUES (?, ?, 0, ?)',
        [u.id, sha256(`${u.id}:${code}`), Date.now() + CODE_MS]);
      const text = `Your Topset reset code is ${code}. It works for 15 minutes.\n\nIf you didn't ask for it, ignore this email.`;
      const r = await fetch(MAIL_SCRIPT_URL, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(20000),
        body: JSON.stringify({ secret: MAIL_SCRIPT_SECRET, to: email, subject: `Topset reset code: ${code}`, text, html: `<p>${text.replace('\n\n', '</p><p>')}</p>` }),
      });
      if (!(await r.json().catch(() => ({}))).ok) throw httpError(502, 'The email could not be sent. Try again later.');
    }
    return { ok: true }; // same answer whether or not the account exists
  });

  route('POST', '/api/topset/reset', async (req, _m, body) => {
    rateLimit(`topset-reset:${ip(req)}`, 20, 3600e3);
    const email = readEmail(body.email);
    const pw = newPassword(body.password);
    const [u] = await q('SELECT * FROM topset_users WHERE email = ?', [email]);
    // Count the attempt first, so parallel guesses can't get extra tries.
    const [c] = u ? await q('UPDATE topset_codes SET tries = tries + 1 WHERE user_id = ? AND tries < ? AND expires_at > ? RETURNING code_hash',
      [u.id, CODE_TRIES, Date.now()]) : [];
    if (!c || c.code_hash !== sha256(`${u.id}:${String(body.code ?? '').trim()}`)) throw httpError(403, 'That code is wrong or has expired.');
    await db.batch([
      { sql: 'UPDATE topset_users SET password = ? WHERE id = ?', args: [await hash(pw), u.id] },
      { sql: 'DELETE FROM topset_codes WHERE user_id = ?', args: [u.id] },
      { sql: 'DELETE FROM topset_sessions WHERE user_id = ?', args: [u.id] },
    ], 'write');
    return startSession(u);
  });

  route('POST', '/api/topset/delete', async (req, _m, body) => {
    const u = await requireUser(req);
    rateLimit(`topset-delete:${u.id}`, 10, 15 * 60e3);
    if (body.idToken) {
      if ((await verifyGoogleIdToken(body.idToken)).sub !== u.google_sub) throw httpError(403, 'Choose the Google account you signed in with.');
    } else if (!(await matches(String(body.password ?? '').slice(0, 200), u.password))) throw httpError(403, 'Wrong password.');
    await db.batch(['logs', 'codes', 'sessions'].map((t) => ({ sql: `DELETE FROM topset_${t} WHERE user_id = ?`, args: [u.id] }))
      .concat({ sql: 'DELETE FROM topset_users WHERE id = ?', args: [u.id] }), 'write');
    return { ok: true };
  });

  // ?rev=N: leaves the data out when the caller already has that revision.
  route('GET', '/api/topset/log', async (req) => {
    const u = await requireUser(req);
    const have = Number(new URL(req.url, 'http://x').searchParams.get('rev') ?? -1);
    const [head] = await q('SELECT rev FROM topset_logs WHERE user_id = ?', [u.id]);
    if (!head) return { rev: 0 };
    if (Number(head.rev) === have) return { rev: have };
    const [r] = await q('SELECT rev, data FROM topset_logs WHERE user_id = ?', [u.id]);
    return { rev: Number(r.rev), data: r.data };
  });

  route('PUT', '/api/topset/log', async (req, _m, body) => {
    const u = await requireUser(req);
    rateLimit(`topset-save:${u.id}`, 600, 3600e3);
    const rev = Number(body.rev);
    if (!Number.isInteger(rev) || rev < 0 || typeof body.data !== 'string' || !body.data) throw httpError(400, 'Invalid data');
    const r = await db.execute(rev === 0
      ? { sql: 'INSERT INTO topset_logs (user_id, rev, data, updated_at) VALUES (?, 1, ?, ?) ON CONFLICT (user_id) DO NOTHING', args: [u.id, body.data, Date.now()] }
      : { sql: 'UPDATE topset_logs SET rev = rev + 1, data = ?, updated_at = ? WHERE user_id = ? AND rev = ?', args: [body.data, Date.now(), u.id, rev] });
    if (!r.rowsAffected) throw httpError(409, 'Changed on another phone');
    return { rev: rev + 1 };
  }, MAX_DATA);
}

module.exports = { TABLES, migrate, register };

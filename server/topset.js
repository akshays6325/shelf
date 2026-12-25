// Topset accounts: email and password sign-in, plus one saved copy of each person's workout log.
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
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const TABLES = [
  `CREATE TABLE IF NOT EXISTS topset_users (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     email TEXT UNIQUE NOT NULL,
     password TEXT NOT NULL,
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

function register({ route, db, q, httpError, rateLimit, sha256 }) {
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
  async function startSession(user) {
    const token = crypto.randomBytes(32).toString('base64url');
    await q('INSERT INTO topset_sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)',
      [sha256(token), user.id, Date.now() + SESSION_DAYS * 864e5]);
    return { token, email: user.email };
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
    if (!r.rowsAffected) throw httpError(409, 'That email already has an account. Sign in instead.');
    const [u] = await q('SELECT * FROM topset_users WHERE email = ?', [email]);
    return startSession(u);
  });

  route('POST', '/api/topset/login', async (req, _m, body) => {
    rateLimit(`topset-auth:${ip(req)}`, 30, 15 * 60e3);
    const email = readEmail(body.email);
    rateLimit(`topset-login:${email}`, 10, 15 * 60e3);
    const [u] = await q('SELECT * FROM topset_users WHERE email = ?', [email]);
    if (!(await matches(String(body.password ?? '').slice(0, 200), u?.password))) throw httpError(403, 'Wrong email or password.');
    return startSession(u);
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
    if (!(await matches(String(body.password ?? '').slice(0, 200), u.password))) throw httpError(403, 'Wrong password.');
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

module.exports = { TABLES, register };

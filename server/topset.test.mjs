// node --test server/topset.test.mjs    runs the real server on a throwaway database with a fake mail relay
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createClient } from '@libsql/client';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'topset-'));
const PORT = 5197;
const mails = [];
let server, relay;

// Stands in for Google: the server is started with fetch patched to hand out this key instead of Google's.
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const patch = `const real = globalThis.fetch; globalThis.fetch = (u, o) => String(u).startsWith('https://www.googleapis.com/') ? Promise.resolve(new Response(${JSON.stringify(JSON.stringify({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k' }] }))})) : real(u, o);`;
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function google(sub, email, extra = {}, key = privateKey) {
  const body = `${b64({ alg: 'RS256', kid: 'k' })}.${b64({ iss: 'https://accounts.google.com', aud: 'web-client', sub, email, email_verified: true, exp: Date.now() / 1000 + 600, ...extra })}`;
  return `${body}.${crypto.sign('RSA-SHA256', Buffer.from(body), key).toString('base64url')}`;
}
const signIn = (idToken, more) => api('POST', '/api/topset/google', { idToken, ...more });
let n = 0;
const api = async (method, p, body, token, ip = `10.0.0.${++n % 250}`) => {
  const r = await fetch(`http://127.0.0.1:${PORT}${p}`, {
    method, body: body && JSON.stringify(body),
    headers: { 'x-forwarded-for': ip, ...(token && { authorization: `Bearer ${token}` }) },
  });
  return { status: r.status, ...(await r.json()) };
};

test.before(async () => {
  relay = http.createServer(async (req, res) => {
    let s = ''; for await (const c of req) s += c;
    mails.push(JSON.parse(s)); res.end('{"ok":true}');
  }).listen(5198);
  // A database from before Google sign-in, to prove the upgrade keeps the accounts in it.
  const url = pathToFileURL(path.join(dir, 't.db')).href;
  const old = createClient({ url });
  await old.batch([
    'CREATE TABLE topset_users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE NOT NULL, password TEXT NOT NULL, created_at INTEGER NOT NULL)',
    "INSERT INTO topset_users (email, password, created_at) VALUES ('old@gmail.com', 'aa$bb', 1)",
  ], 'write');
  old.close();
  server = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(patch)}`, fileURLToPath(new URL('server.js', import.meta.url))], {
    env: { ...process.env, PORT, TURSO_DATABASE_URL: url, GOOGLE_CLIENT_IDS: 'web-client', TURSO_AUTH_TOKEN: '', MAIL_SCRIPT_URL: 'http://127.0.0.1:5198', MAIL_SCRIPT_SECRET: 's' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((ok) => server.stdout.once('data', ok));
});
test.after(() => { server.kill(); relay.close(); });

test('sign up, sign in and out', async () => {
  assert.equal((await api('POST', '/api/topset/signup', { email: 'nope', password: 'longenough' })).status, 400);
  assert.equal((await api('POST', '/api/topset/signup', { email: 'a@x.com', password: 'short' })).status, 400);
  const a = await api('POST', '/api/topset/signup', { email: ' A@x.com ', password: 'password-1' });
  assert.equal(a.email, 'a@x.com');
  assert.equal((await api('POST', '/api/topset/signup', { email: 'a@x.com', password: 'password-2' })).status, 409);
  assert.equal((await api('POST', '/api/topset/login', { email: 'a@x.com', password: 'wrong' })).status, 403);
  assert.equal((await api('POST', '/api/topset/login', { email: 'no@x.com', password: 'wrong' })).status, 403);
  const b = await api('POST', '/api/topset/login', { email: 'a@x.com', password: 'password-1' });
  await api('POST', '/api/topset/logout', {}, b.token);
  assert.equal((await api('GET', '/api/topset/log', null, b.token)).status, 401);
  assert.equal((await api('GET', '/api/topset/log', null, a.token)).rev, 0);
  assert.equal((await api('GET', '/api/topset/log')).status, 401);
});

test('saves the log and refuses stale writes', async () => {
  const a = await api('POST', '/api/topset/signup', { email: 'log@x.com', password: 'password-1' });
  const other = await api('POST', '/api/topset/signup', { email: 'other@x.com', password: 'password-1' });
  const big = 'x'.repeat(300_000);
  assert.equal((await api('PUT', '/api/topset/log', { rev: 0, data: big }, a.token)).rev, 1);
  assert.equal((await api('PUT', '/api/topset/log', { rev: 0, data: 'b' }, a.token)).status, 409);
  assert.equal((await api('GET', '/api/topset/log?rev=1', null, a.token)).data, undefined);
  assert.equal((await api('GET', '/api/topset/log?rev=-1', null, a.token)).data, big);
  const race = await Promise.all([1, 2, 3].map((i) => api('PUT', '/api/topset/log', { rev: 1, data: `v${i}` }, a.token)));
  assert.deepEqual(race.map((r) => r.status).sort(), [200, 409, 409]);
  assert.equal((await api('GET', '/api/topset/log', null, other.token)).rev, 0);
  assert.equal((await api('PUT', '/api/topset/log', { rev: 2, data: 'x'.repeat(5 << 20) }, a.token).catch(() => ({ status: 413 }))).status, 413);
});

test('password reset', async () => {
  const a = await api('POST', '/api/topset/signup', { email: 'r@x.com', password: 'password-1' });
  assert.equal((await api('POST', '/api/topset/forgot', { email: 'ghost@x.com' })).status, 200);
  assert.equal(mails.length, 0);
  await api('POST', '/api/topset/forgot', { email: 'r@x.com' });
  const code = mails[0].text.match(/\d{6}/)[0];
  const wrong = code === '000000' ? '111111' : '000000';
  assert.equal((await api('POST', '/api/topset/reset', { email: 'r@x.com', code: wrong, password: 'password-2' })).status, 403);
  const b = await api('POST', '/api/topset/reset', { email: 'r@x.com', code, password: 'password-2' });
  assert.ok(b.token);
  assert.equal((await api('GET', '/api/topset/log', null, a.token)).status, 401);
  assert.equal((await api('POST', '/api/topset/reset', { email: 'r@x.com', code, password: 'password-3' })).status, 403);
  await api('POST', '/api/topset/forgot', { email: 'r@x.com' });
  const second = mails[1].text.match(/\d{6}/)[0];
  for (let i = 0; i < 5; i++) await api('POST', '/api/topset/reset', { email: 'r@x.com', code: 'nope', password: 'password-3' });
  assert.equal((await api('POST', '/api/topset/reset', { email: 'r@x.com', code: second, password: 'password-3' })).status, 403);
});

test('google: refuses tokens that are not from Google, for us, or current', async () => {
  const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  for (const t of ['', 'a.b.c', google('1', 'g@gmail.com', {}, other), google('1', 'g@gmail.com', { aud: 'other-app' }),
    google('1', 'g@gmail.com', { iss: 'https://evil.com' }), google('1', 'g@gmail.com', { exp: 1 }), google('1', 'g@gmail.com', { email_verified: false })]) {
    assert.equal((await signIn(t)).status, 401);
  }
});

test('google: new account, same one again, even after the email changes', async () => {
  const a = await signIn(google('10', 'New@gmail.com'));
  assert.deepEqual([a.email, a.google], ['new@gmail.com', true]);
  await api('PUT', '/api/topset/log', { rev: 0, data: 'sets' }, a.token);
  const b = await signIn(google('10', 'renamed@gmail.com'));
  assert.equal((await api('GET', '/api/topset/log', null, b.token)).data, 'sets');
  for (const password of ['', 'password-1']) assert.equal((await api('POST', '/api/topset/login', { email: 'new@gmail.com', password })).status, 403);
  assert.match((await api('POST', '/api/topset/signup', { email: 'new@gmail.com', password: 'password-1' })).error, /Google/);
  assert.equal((await signIn(google('11', 'new@gmail.com'), { replace: true })).status, 409); // someone else's Google account
  const race = await Promise.all([1, 2, 3].map(() => signIn(google('12', 'race@gmail.com'))));
  assert.deepEqual(race.map((r) => r.status), [200, 200, 200]);
});

test('google: a password account needs its password', async () => {
  const a = await api('POST', '/api/topset/signup', { email: 'pw@x.com', password: 'password-1' });
  await api('PUT', '/api/topset/log', { rev: 0, data: 'mine' }, a.token);
  const t = google('20', 'pw@x.com');
  const ask = await signIn(t);
  assert.deepEqual([ask.status, ask.link, ask.canReplace, ask.token], [409, true, false, undefined]);
  assert.equal((await signIn(t, { password: 'wrong' })).status, 403);
  assert.equal((await signIn(t, { replace: true })).status, 409); // Google doesn't vouch for x.com
  const b = await signIn(t, { password: 'password-1' });
  assert.equal((await api('GET', '/api/topset/log', null, b.token)).data, 'mine');
  assert.equal((await api('POST', '/api/topset/login', { email: 'pw@x.com', password: 'password-1' })).status, 200);
  assert.equal((await api('GET', '/api/topset/log', null, a.token)).status, 200);
});

test('google: a forgotten password is replaced and stops working', async () => {
  const a = await api('POST', '/api/topset/signup', { email: 'lost@gmail.com', password: 'password-1' });
  await api('PUT', '/api/topset/log', { rev: 0, data: 'mine' }, a.token);
  const t = google('30', 'lost@gmail.com');
  assert.equal((await signIn(t)).canReplace, true);
  const b = await signIn(t, { replace: true });
  assert.equal((await api('GET', '/api/topset/log', null, b.token)).data, 'mine');
  assert.equal((await api('GET', '/api/topset/log', null, a.token)).status, 401);
  assert.equal((await api('POST', '/api/topset/login', { email: 'lost@gmail.com', password: 'password-1' })).status, 403);
  assert.equal((await signIn(google('31', 'w@work.com', { hd: 'work.com' }))).status, 200);
  assert.equal((await signIn(google('32', 'old@gmail.com'))).link, true); // from before the upgrade
});

test('google: deleting takes the same Google account', async () => {
  const a = await signIn(google('40', 'del@gmail.com'));
  for (const body of [{}, { password: '' }, { idToken: google('41', 'del@gmail.com') }]) assert.equal((await api('POST', '/api/topset/delete', body, a.token)).status, 403);
  assert.equal((await api('POST', '/api/topset/delete', { idToken: google('40', 'del@gmail.com') }, a.token)).status, 200);
  assert.equal((await api('GET', '/api/topset/log', null, a.token)).status, 401);
  const p = await api('POST', '/api/topset/signup', { email: 'del2@x.com', password: 'password-1' });
  assert.equal((await api('POST', '/api/topset/delete', { idToken: google('42', 'del2@x.com') }, p.token)).status, 403); // never linked
});

test('delete account, rate limits, and reviews still answer', async () => {
  const a = await api('POST', '/api/topset/signup', { email: 'd@x.com', password: 'password-1' });
  await api('PUT', '/api/topset/log', { rev: 0, data: 'mine' }, a.token);
  assert.equal((await api('POST', '/api/topset/delete', { password: 'bad' }, a.token)).status, 403);
  assert.equal((await api('POST', '/api/topset/delete', { password: 'password-1' }, a.token)).status, 200);
  assert.equal((await api('GET', '/api/topset/log', null, a.token)).status, 401);
  const again = await api('POST', '/api/topset/signup', { email: 'd@x.com', password: 'password-1' });
  assert.equal((await api('GET', '/api/topset/log', null, again.token)).rev, 0);
  let last; for (let i = 0; i < 11; i++) last = await api('POST', '/api/topset/login', { email: 'd@x.com', password: 'bad' });
  assert.equal(last.status, 429);
  assert.deepEqual((await api('GET', '/api/ratings')).apps, {});
  assert.equal((await api('GET', '/api/me')).status, 401);
});

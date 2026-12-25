// node --test server/topset.test.mjs    runs the real server on a throwaway database with a fake mail relay
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'topset-'));
const PORT = 5197;
const mails = [];
let server, relay;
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
  server = spawn(process.execPath, [fileURLToPath(new URL('server.js', import.meta.url))], {
    env: { ...process.env, PORT, TURSO_DATABASE_URL: pathToFileURL(path.join(dir, 't.db')).href, TURSO_AUTH_TOKEN: '', MAIL_SCRIPT_URL: 'http://127.0.0.1:5198', MAIL_SCRIPT_SECRET: 's' },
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

// Runs the real server.js against a small OpenID provider on this machine.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { WebSocket } = require('ws');
const { emailAllowed, safeBack } = require('../lib/auth');

const HOST = 'orbit.example.com';
const ORIGIN = `https://${HOST}`;
const SECRET = 'test-secret';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-auth-'));
const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const other = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const children = [];

let issuer;
let idp;
let claimsFor; // what the next id_token says
let signWith = privateKey;
let tokenRequest;

function idToken(claims) {
  const input = `${b64({ alg: 'ES256', kid: 'k1' })}.${b64(claims)}`;
  return `${input}.${crypto.sign('sha256', Buffer.from(input), { key: signWith, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
}

function startServer(port, config) {
  const file = path.join(tmp, `auth-${port}.json`);
  if (config !== undefined) fs.writeFileSync(file, config);
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(port), ORBIT_DEV: '1', ORBIT_AUTH_CONFIG: file },
  });
  children.push(child);
  return new Promise((resolve, reject) => {
    let log = '';
    const on = (d) => { log += d; if (log.includes('running on')) resolve(); };
    child.stdout.on('data', on);
    child.stderr.on('data', on);
    child.on('exit', () => reject(new Error(log)));
  });
}

function get(port, url, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: url, method, headers: { Host: HOST, ...headers } }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

function ws(port, headers) {
  return new Promise((resolve) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/`, { headers });
    socket.on('open', () => { socket.terminate(); resolve('open'); });
    socket.on('unexpected-response', (_req, res) => { resolve(res.statusCode); });
    socket.on('error', () => {});
  });
}

const cookieOf = (res, name) => (res.headers['set-cookie'] || []).map((c) => c.split(';')[0]).find((c) => c.startsWith(`${name}=`));

/** The whole sign-in, as a browser walks it. */
async function signIn(port, person, change = {}) {
  const start = await get(port, `/auth/login?back=${encodeURIComponent(change.back || '/')}`);
  const asked = new URL(start.headers.location).searchParams;
  const now = Math.floor(Date.now() / 1000);
  claimsFor = { iss: issuer, aud: 'orbit', sub: 'u1', iat: now, exp: now + 300, nonce: asked.get('nonce'), ...person, ...change.claims };
  const done = await get(port, `/auth/callback?code=c1&state=${change.state || asked.get('state')}&iss=${encodeURIComponent(issuer)}`,
    change.noCookie ? {} : { Cookie: cookieOf(start, '__Host-orbit_login') });
  return { start, asked, done, session: cookieOf(done, '__Host-orbit_session') };
}

const PORT = 38911;
test.before(async () => {
  idp = http.createServer((req, res) => {
    const json = (o) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)); };
    if (req.url === '/.well-known/openid-configuration') {
      return json({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks.json` });
    }
    if (req.url === '/jwks.json') return json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1' }] });
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      tokenRequest = { auth: req.headers.authorization, form: new URLSearchParams(body) };
      json({ id_token: idToken(claimsFor) });
    });
  });
  await new Promise((r) => idp.listen(0, '127.0.0.1', r));
  issuer = `http://127.0.0.1:${idp.address().port}`;
  const good = { issuer, clientId: 'orbit', clientSecret: SECRET, origin: ORIGIN, allowedEmailDomains: ['example.com'] };
  await startServer(PORT, JSON.stringify(good));
  await startServer(PORT + 1, '{"clientSecret": "oops');
  await startServer(PORT + 2, undefined);
});
test.after(() => { children.forEach((c) => { c.removeAllListeners('exit'); c.kill('SIGKILL'); }); idp.close(); fs.rmSync(tmp, { recursive: true }); });

test('remote requests without a session are refused, everywhere', async () => {
  for (const p of ['/', '/index.html', '/js/control.js', '/api/settings', '/api/status', '/preview.mjpeg', '/cdp/json', '/cdp/json/version']) {
    assert.equal((await get(PORT, p)).status, 401, p);
  }
  for (const p of ['/api/reboot', '/api/update', '/api/navigate', '/api/settings', '/auth/login']) {
    assert.equal((await get(PORT, p, {}, 'POST')).status, 401, p);
  }
  assert.equal(await ws(PORT, { Host: HOST }), 401);
  assert.equal(await ws(PORT, { Host: '192.168.1.20' }), 401);
});

test('a page goes to sign-in, also from the LAN address', async () => {
  for (const Host of [HOST, '192.168.1.20']) {
    const res = await get(PORT, '/?a=1', { Host, Accept: 'text/html' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, `${ORIGIN}/auth/login?back=${encodeURIComponent('/?a=1')}`);
  }
});

test('the kiosk itself needs no sign-in, a relayed request does', async () => {
  const local = { Host: `localhost:${PORT}` };
  assert.equal((await get(PORT, '/api/kiosk-target', local)).status, 200);
  assert.equal((await get(PORT, '/', local)).status, 200);
  assert.equal(await ws(PORT, local), 'open');
  assert.equal((await get(PORT, '/api/settings', { ...local, 'Cf-Connecting-Ip': '1.2.3.4' })).status, 401);
  assert.equal((await get(PORT, '/api/settings', { ...local, 'X-Forwarded-For': '1.2.3.4' })).status, 401);
  assert.equal((await get(PORT, '/api/settings', { Host: 'localhost.evil.com' })).status, 401);
});

test('an employee signs in and gets the panel, api and websocket', async () => {
  const { asked, done, session } = await signIn(PORT, { email: 'Anna@Example.com' }, { back: '/?x=1' });
  assert.equal(done.status, 302);
  assert.equal(done.headers.location, '/?x=1');
  assert.equal(asked.get('redirect_uri'), `${ORIGIN}/auth/callback`);
  assert.equal(tokenRequest.auth, `Basic ${Buffer.from(`orbit:${SECRET}`).toString('base64')}`);
  assert.equal(crypto.createHash('sha256').update(tokenRequest.form.get('code_verifier')).digest('base64url'), asked.get('code_challenge'));
  assert.match(done.headers['set-cookie'].join(), /__Host-orbit_session=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Lax/);

  assert.equal((await get(PORT, '/', { Cookie: session })).status, 200);
  const api = await get(PORT, '/api/settings', { Cookie: session });
  assert.equal(api.status, 200);
  assert.match(api.headers['cache-control'], /private/);
  assert.equal(await ws(PORT, { Host: HOST, Cookie: session, Origin: ORIGIN }), 'open');
  assert.equal(await ws(PORT, { Host: HOST, Cookie: session, Origin: 'https://other.example.com' }), 403);
  assert.equal((await get(PORT, '/api/reboot', { Cookie: session, Origin: 'https://other.example.com' }, 'POST')).status, 403);
});

test('others are refused', async () => {
  for (const email of ['a@evil.com', 'a@evil.com@example.com', 'a@example.com.evil.com', '@example.com', undefined]) {
    const { done, session } = await signIn(PORT, { email });
    assert.equal(done.status, 403, String(email));
    assert.equal(session, undefined);
  }
});

test('a tampered or foreign sign-in is refused', async () => {
  const email = 'a@example.com';
  const past = Math.floor(Date.now() / 1000) - 3600;
  const cases = [
    { state: 'x' }, { noCookie: true }, { claims: { nonce: 'x' } }, { claims: { aud: 'other' } },
    { claims: { iss: 'https://evil.com' } }, { claims: { exp: past } },
  ];
  for (const c of cases) assert.equal((await signIn(PORT, { email }, c)).session, undefined, JSON.stringify(c));
  signWith = other.privateKey;
  assert.equal((await signIn(PORT, { email })).session, undefined, 'wrong key');
  signWith = privateKey;

  const { start, session } = await signIn(PORT, { email });
  const [name, value] = session.split(/=(.*)/s);
  const [body, sig] = value.split('.');
  const forged = b64({ sub: 'u1', email: 'b@example.com', exp: 9999999999 });
  const login = cookieOf(start, '__Host-orbit_login').split(/=(.*)/s)[1];
  for (const v of [`${forged}.${sig}`, `${body}.`, body, login]) {
    assert.equal((await get(PORT, '/api/settings', { Cookie: `${name}=${v}` })).status, 401);
  }
});

test('a broken config closes remote access, not the kiosk', async () => {
  assert.equal((await get(PORT + 1, '/api/settings')).status, 503);
  assert.equal(await ws(PORT + 1, { Host: HOST }), 401);
  assert.equal((await get(PORT + 1, '/api/settings', { Host: 'localhost' })).status, 200);
});

test('no config leaves the panel as it was', async () => {
  assert.equal((await get(PORT + 2, '/api/settings')).status, 200);
  assert.equal(await ws(PORT + 2, { Host: HOST }), 'open');
});

test('back is a path on this host', () => {
  for (const bad of ['//evil.com', '/\\evil.com', 'https://evil.com', '/\t/evil.com', '/.//evil.com', '/auth/logout', undefined, ['/']]) {
    assert.equal(safeBack(bad), '/', String(bad));
  }
  assert.equal(safeBack('/a?b=1'), '/a?b=1');
  assert.equal(emailAllowed('a@sub.example.com', ['example.com']), false);
});

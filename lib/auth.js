// Sign-in for the control panel, through an OpenID Connect provider.
//
// Off until a config file exists (see auth.example.json). Read once at start:
//   no file            -> no sign-in, the panel is open as before
//   file present, bad  -> closed: remote requests get 503, never an open panel
//
// Everything that arrives over the network needs a session: pages, API, static
// files, the MJPEG stream and both websockets. The kiosk itself does not. Its
// launcher, chromium and the Ctrl+Alt+A panel talk to http://localhost, and
// must keep working with no internet. See isLocal() for what counts.
//
// Sessions are signed cookies, not server state, so "Update from Git" and
// restarts don't sign anyone out. No npm dependency on purpose: a panel update
// at a venue must not hinge on fetching a new package.

const crypto = require('crypto');
const fs = require('fs');

const DEFAULT_CONFIG_PATH = '/etc/orbit-control/auth.json';
const SESSION_TTL_S = 12 * 3600;
const LOGIN_TTL_S = 600;
const CLOCK_TOLERANCE_S = 60;
const FETCH_TIMEOUT_MS = 10000;
// __Host-: the browser only accepts these over https, for this exact host.
const SESSION_COOKIE = '__Host-orbit_session';
const LOGIN_COOKIE = '__Host-orbit_login';

const random = (n = 32) => crypto.randomBytes(n).toString('base64url');
const nowS = () => Math.floor(Date.now() / 1000);

function loadConfig(file = process.env.ORBIT_AUTH_CONFIG || DEFAULT_CONFIG_PATH) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { enabled: false };
    return { enabled: true, error: `cannot read ${file}: ${err.code}` };
  }
  try {
    const c = JSON.parse(raw);
    for (const key of ['issuer', 'clientId', 'clientSecret', 'origin']) {
      if (typeof c[key] !== 'string' || !c[key].trim()) throw new Error(`"${key}" is missing`);
    }
    const domains = (Array.isArray(c.allowedEmailDomains) ? c.allowedEmailDomains : [])
      .map((d) => String(d).trim().toLowerCase().replace(/^@/, ''))
      .filter(Boolean);
    if (!domains.length) throw new Error('"allowedEmailDomains" is empty');
    const origin = new URL(c.origin);
    if (origin.protocol !== 'https:') throw new Error('"origin" must be https');
    return {
      enabled: true,
      issuer: c.issuer.trim().replace(/\/+$/, ''),
      clientId: c.clientId.trim(),
      clientSecret: c.clientSecret.trim(),
      origin: origin.origin,
      domains,
    };
  } catch (err) {
    // JSON.parse quotes the text it failed on, which could be the secret.
    const why = err instanceof SyntaxError ? 'not valid JSON' : err.message;
    return { enabled: true, error: `${file}: ${why}` };
  }
}

function emailAllowed(email, domains) {
  if (typeof email !== 'string') return false;
  const parts = email.split('@');
  return parts.length === 2 && parts[0] !== '' && domains.includes(parts[1].toLowerCase());
}

/** A path on this host, or "/". Resolved by the URL parser, as a browser would. */
function safeBack(value) {
  if (typeof value !== 'string' || !value.startsWith('/')) return '/';
  try {
    const url = new URL(value, 'https://panel.invalid');
    if (url.origin !== 'https://panel.invalid' || url.pathname.startsWith('/auth/')) return '/';
    const back = url.pathname + url.search;
    return back.startsWith('//') ? '/' : back;
  } catch {
    return '/';
  }
}

function readCookie(header, name) {
  for (const part of (header || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

/**
 * The kiosk's own requests: from this machine, addressed to localhost, and not
 * relayed. cloudflared also connects from loopback, but keeps the public Host
 * and adds Cf-* headers. A page that rebinds its DNS to 127.0.0.1 has its own
 * name in Host.
 */
function isLocal(req) {
  const addr = req.socket.remoteAddress || '';
  if (!/^(127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/.test(addr)) return false;
  if (!/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(req.headers.host || '')) return false;
  return !['cf-connecting-ip', 'cf-ray', 'x-forwarded-for', 'x-forwarded-host', 'forwarded']
    .some((h) => req.headers[h] !== undefined);
}

function page(title, text, link) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0"><title>OrbitControl</title>
<style>body{font-family:system-ui,sans-serif;background:#111;color:#eee;display:grid;place-items:center;min-height:100vh;margin:0}
main{max-width:26rem;padding:2rem;text-align:center}a{color:#f5bb11}</style></head>
<body><main><h1>${title}</h1><p>${text}</p>${link ? `<p><a href="${link[0]}">${link[1]}</a></p>` : ''}</main></body></html>`;
}

function createAuth(config = loadConfig()) {
  const enabled = config.enabled;
  const callback = `${config.origin}/auth/callback`;
  const key = enabled && !config.error
    ? Buffer.from(crypto.hkdfSync('sha256', config.clientSecret, '', 'orbit-control cookies', 32))
    : null;

  // --- Signed cookies ----------------------------------------------------
  // `kind` is part of what is signed, so a login cookie is never a session.
  const mac = (kind, body) => crypto.createHmac('sha256', key).update(`${kind}.${body}`).digest();

  function seal(kind, data, ttl) {
    const body = Buffer.from(JSON.stringify({ ...data, exp: nowS() + ttl })).toString('base64url');
    return `${body}.${mac(kind, body).toString('base64url')}`;
  }

  function open(kind, value) {
    const [body, sig, extra] = (value || '').split('.');
    if (!body || !sig || extra !== undefined) return null;
    const given = Buffer.from(sig, 'base64url');
    const want = mac(kind, body);
    if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return null;
    try {
      const data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
      return data.exp > nowS() ? data : null;
    } catch {
      return null;
    }
  }

  const setCookie = (name, value, maxAge) =>
    `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;

  function sessionOf(req) {
    if (!key) return null;
    const s = open('session', readCookie(req.headers.cookie, SESSION_COOKIE));
    // Checked again here so narrowing the domains takes effect at once.
    return s && emailAllowed(s.email, config.domains) ? s : null;
  }

  // --- The provider --------------------------------------------------------
  let discovery = null;
  let keys = [];

  async function getJson(url, init = {}) {
    const res = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`${new URL(url).pathname} answered ${res.status}`);
    return res.json();
  }

  async function discover() {
    if (discovery) return discovery;
    const doc = await getJson(`${config.issuer}/.well-known/openid-configuration`);
    if (doc.issuer !== config.issuer) throw new Error('discovery names another issuer');
    discovery = doc;
    return doc;
  }

  async function signingKey(kid) {
    const find = () => keys.find((k) => k.kid === kid && k.kty === 'EC' && k.crv === 'P-256');
    if (!find()) keys = (await getJson((await discover()).jwks_uri)).keys || [];
    const jwk = find();
    if (!jwk) throw new Error('id_token signed with an unknown key');
    return crypto.createPublicKey({ key: jwk, format: 'jwk' });
  }

  async function verifyIdToken(token, nonce) {
    const parts = String(token).split('.');
    if (parts.length !== 3) throw new Error('id_token is malformed');
    const decode = (s) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));
    const header = decode(parts[0]);
    if (header.alg !== 'ES256') throw new Error('id_token has another algorithm');
    const ok = crypto.verify(
      'sha256',
      Buffer.from(`${parts[0]}.${parts[1]}`),
      { key: await signingKey(header.kid), dsaEncoding: 'ieee-p1363' },
      Buffer.from(parts[2], 'base64url'),
    );
    if (!ok) throw new Error('id_token signature is wrong');
    const claims = decode(parts[1]);
    const now = nowS();
    if (claims.iss !== config.issuer) throw new Error('id_token has another issuer');
    if (claims.aud !== config.clientId) throw new Error('id_token is for another client');
    if (typeof claims.exp !== 'number' || claims.exp < now - CLOCK_TOLERANCE_S) throw new Error('id_token has expired');
    if (typeof claims.iat !== 'number' || claims.iat > now + CLOCK_TOLERANCE_S) throw new Error('id_token is from the future (check the clock)');
    if (claims.nonce !== nonce) throw new Error('id_token has another nonce');
    if (!claims.sub) throw new Error('id_token has no subject');
    return claims;
  }

  // --- Routes ----------------------------------------------------------------
  async function login(req, res) {
    // The cookies and the registered callback only exist on the public origin.
    const back = safeBack(req.query.back);
    if (req.headers.host !== new URL(config.origin).host) {
      return res.redirect(302, `${config.origin}/auth/login?back=${encodeURIComponent(back)}`);
    }
    const doc = await discover();
    const pending = { state: random(), nonce: random(16), verifier: random(), back };
    const url = new URL(doc.authorization_endpoint);
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: config.clientId,
      redirect_uri: callback,
      scope: 'openid email profile',
      state: pending.state,
      nonce: pending.nonce,
      code_challenge: crypto.createHash('sha256').update(pending.verifier).digest('base64url'),
      code_challenge_method: 'S256',
      ...(req.query.switch === '1' ? { prompt: 'select_account' } : {}),
    }).toString();
    res.append('Set-Cookie', setCookie(LOGIN_COOKIE, seal('login', pending, LOGIN_TTL_S), LOGIN_TTL_S));
    res.redirect(302, url.toString());
  }

  async function finish(req, res) {
    const pending = open('login', readCookie(req.headers.cookie, LOGIN_COOKIE));
    res.append('Set-Cookie', setCookie(LOGIN_COOKIE, '', 0));
    const { code, state, error, iss } = req.query;
    if (error || !pending || typeof code !== 'string' || state !== pending.state
      || (iss !== undefined && iss !== config.issuer)) {
      return res.status(400).send(page('Sign-in did not finish', 'It was cancelled or took too long.', ['/', 'Try again']));
    }
    const basic = Buffer.from(`${encodeURIComponent(config.clientId)}:${encodeURIComponent(config.clientSecret)}`).toString('base64');
    const answer = await getJson((await discover()).token_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', Authorization: `Basic ${basic}` },
      body: new URLSearchParams({
        grant_type: 'authorization_code', code, redirect_uri: callback, code_verifier: pending.verifier,
      }).toString(),
    });
    const claims = await verifyIdToken(answer.id_token, pending.nonce);
    if (!emailAllowed(claims.email, config.domains)) {
      console.warn('[auth] refused a sign-in: not an allowed email domain');
      return res.status(403).send(page('No access', 'This account may not control this kiosk.',
        ['/auth/login?switch=1', 'Use another account']));
    }
    res.append('Set-Cookie', setCookie(SESSION_COOKIE,
      seal('session', { sub: claims.sub, email: claims.email }, SESSION_TTL_S), SESSION_TTL_S));
    res.redirect(302, pending.back);
  }

  const guard = (handler) => async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      await handler(req, res);
    } catch (err) {
      console.error('[auth]', err.message);
      if (!res.headersSent) {
        res.status(502).send(page('Sign-in is not available', 'The sign-in service could not be reached or gave an unexpected answer.', ['/', 'Try again']));
      }
    }
  };

  const sameOrigin = (req) => !req.headers.origin || req.headers.origin === config.origin;

  /** Express: mount before every route and before express.static. */
  function middleware(req, res, next) {
    if (!enabled || isLocal(req)) return next();
    if (config.error) {
      return res.status(503).set('Cache-Control', 'no-store')
        .send(page('Sign-in is not set up', 'The sign-in configuration on this device is not valid.'));
    }
    if (req.method === 'GET' && req.path === '/auth/login') return guard(login)(req, res);
    if (req.method === 'GET' && req.path === '/auth/callback') return guard(finish)(req, res);
    if (req.method === 'GET' && req.path === '/auth/logout') {
      res.append('Set-Cookie', setCookie(SESSION_COOKIE, '', 0));
      return res.set('Cache-Control', 'no-store')
        .send(page('Signed out', 'You are signed out of this panel.', ['/auth/login?switch=1', 'Sign in']));
    }

    const session = sessionOf(req);
    if (session) {
      if (req.method !== 'GET' && req.method !== 'HEAD' && !sameOrigin(req)) {
        return res.status(403).json({ error: 'cross-origin request refused' });
      }
      // No shared or browser cache may answer in place of this check.
      res.set('Cache-Control', 'private, no-cache');
      const left = session.exp * 1000 - Date.now();
      const timer = setTimeout(() => res.destroy(), left); // ends a long /preview.mjpeg
      res.on('close', () => clearTimeout(timer));
      return next();
    }
    res.set('Cache-Control', 'no-store');
    const wantsPage = req.method === 'GET' && (req.headers.accept || '').includes('text/html');
    if (wantsPage) return res.redirect(302, `${config.origin}/auth/login?back=${encodeURIComponent(safeBack(req.originalUrl))}`);
    return res.status(401).json({ error: 'sign-in required' });
  }

  /**
   * Websocket upgrades bypass express. Answers and closes the socket itself
   * when refused; otherwise returns { until } (ms), when to hang up, or null
   * for never.
   */
  function allowUpgrade(req, socket) {
    if (!enabled || isLocal(req)) return { until: null };
    const session = sessionOf(req);
    // Cookies follow a websocket opened by any sibling subdomain's page.
    if (session && sameOrigin(req)) return { until: session.exp * 1000 };
    socket.end(`HTTP/1.1 ${session ? '403 Forbidden' : '401 Unauthorized'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    return false;
  }

  if (!enabled) console.warn('[auth] No sign-in configured: the panel is open to anyone who can reach it.');
  else if (config.error) console.error(`[auth] ${config.error}. Remote access is closed until it is fixed.`);
  else console.log(`[auth] Sign-in through ${config.issuer} for ${config.domains.join(', ')}`);

  return { middleware, allowUpgrade };
}

module.exports = { createAuth, loadConfig, emailAllowed, safeBack, isLocal };

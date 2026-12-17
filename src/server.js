import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import session from 'express-session';
import { walkAccounts, listLocations, GbpError } from './gbp.js';
import { COLUMNS, readMaskFor } from '../public/columns.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Load .env if present (Node >= 20.12 / 21.7).
try {
  process.loadEnvFile(path.join(ROOT, '.env'));
} catch {
  /* no .env file; rely on real environment variables */
}

const SCOPE = 'https://www.googleapis.com/auth/business.manage';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const TOKENINFO_URL = 'https://oauth2.googleapis.com/tokeninfo';

export function createApp(env = process.env, { fetchImpl = fetch } = {}) {
  const BASE_URL = (env.BASE_URL || `http://localhost:${env.PORT || 3000}`).replace(/\/$/, '');
  const REDIRECT_URI = `${BASE_URL}/auth/callback`;
  const CLIENT_ID = env.GOOGLE_CLIENT_ID || '';
  const CLIENT_SECRET = env.GOOGLE_CLIENT_SECRET || '';
  const oauthConfigured = Boolean(CLIENT_ID && CLIENT_SECRET);
  const secure = BASE_URL.startsWith('https://');

  let secret = env.SESSION_SECRET;
  if (!secret) {
    secret = crypto.randomBytes(32).toString('hex');
    console.warn('SESSION_SECRET is not set; using a random one (everyone is signed out when the app restarts).');
  }

  const app = express();
  app.disable('x-powered-by');
  if (secure) app.set('trust proxy', 1);
  app.use(express.json({ limit: '20kb' }));
  app.use(
    session({
      name: 'gbpreader.sid',
      secret,
      resave: false,
      saveUninitialized: false,
      cookie: { httpOnly: true, sameSite: 'lax', secure, maxAge: 12 * 60 * 60 * 1000 },
    }),
  );
  app.use(express.static(path.join(ROOT, 'public'), { index: 'index.html' }));

  // ---- token handling -------------------------------------------------------

  async function tokenRequest(params) {
    const res = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error_description || data.error || `Token request failed (HTTP ${res.status})`);
    return data;
  }

  // Returns a getToken() for the session that refreshes the access token when needed.
  function tokenGetter(req) {
    return async () => {
      const t = req.session.tokens;
      if (!t) throw new GbpError('Not signed in.', 401, null);
      if (Date.now() < t.expiresAt - 60_000) return t.accessToken;
      if (!t.refreshToken) throw new GbpError('Your access token has expired. Paste a new one or sign in with Google.', 401, null);
      const data = await tokenRequest({
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        refresh_token: t.refreshToken,
        grant_type: 'refresh_token',
      });
      t.accessToken = data.access_token;
      t.expiresAt = Date.now() + (data.expires_in || 3600) * 1000;
      return t.accessToken;
    };
  }

  // ---- auth routes ------------------------------------------------------------

  app.get('/auth/google', (req, res) => {
    if (!oauthConfigured) return res.status(400).send('Google sign-in is not set up. Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to .env.');
    const state = crypto.randomBytes(16).toString('hex');
    req.session.oauthState = state;
    const u = new URL(AUTH_URL);
    u.search = new URLSearchParams({
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      scope: SCOPE,
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
      state,
    }).toString();
    res.redirect(u.toString());
  });

  app.get('/auth/callback', async (req, res) => {
    const { code, state, error } = req.query;
    if (error) return res.redirect(`/?error=${encodeURIComponent(String(error))}`);
    if (!code || !state || state !== req.session.oauthState) {
      return res.redirect('/?error=' + encodeURIComponent('Sign-in state did not match. Please try again.'));
    }
    delete req.session.oauthState;
    try {
      const data = await tokenRequest({
        code: String(code),
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        redirect_uri: REDIRECT_URI,
        grant_type: 'authorization_code',
      });
      if (!String(data.scope || '').split(' ').includes(SCOPE)) {
        return res.redirect('/?error=' + encodeURIComponent('Google did not grant the business.manage permission. Sign in again and allow it.'));
      }
      req.session.regenerate((err) => {
        if (err) return res.redirect('/?error=' + encodeURIComponent('Could not start a session.'));
        req.session.tokens = {
          method: 'oauth',
          accessToken: data.access_token,
          refreshToken: data.refresh_token || null,
          expiresAt: Date.now() + (data.expires_in || 3600) * 1000,
        };
        res.redirect('/');
      });
    } catch (e) {
      res.redirect('/?error=' + encodeURIComponent(e.message));
    }
  });

  // Sign in with an access token you already have (for example from the
  // OAuth 2.0 Playground). Tokens last about an hour and are not refreshed.
  app.post('/auth/token', async (req, res) => {
    const token = String(req.body?.accessToken || '').trim();
    if (!/^[A-Za-z0-9._\-~+/=]{20,4096}$/.test(token)) return res.status(400).json({ error: 'That does not look like an OAuth access token.' });
    try {
      const info = await fetchImpl(`${TOKENINFO_URL}?access_token=${encodeURIComponent(token)}`);
      const data = await info.json().catch(() => ({}));
      if (!info.ok) return res.status(400).json({ error: `Google did not accept that token (${data.error_description || data.error || info.status}).` });
      if (!String(data.scope || '').split(' ').includes(SCOPE)) {
        return res.status(400).json({ error: `That token does not include the ${SCOPE} scope.` });
      }
      const expiresIn = Number(data.expires_in) || 3000;
      req.session.regenerate((err) => {
        if (err) return res.status(500).json({ error: 'Could not start a session.' });
        req.session.tokens = { method: 'token', accessToken: token, refreshToken: null, expiresAt: Date.now() + expiresIn * 1000 };
        res.json({ ok: true, expiresInSeconds: expiresIn });
      });
    } catch (e) {
      res.status(502).json({ error: `Could not check the token with Google: ${e.message}` });
    }
  });

  app.post('/auth/logout', (req, res) => {
    req.session.destroy(() => res.json({ ok: true }));
  });

  // ---- API ----------------------------------------------------------------------

  app.get('/api/status', (req, res) => {
    const t = req.session.tokens;
    res.json({
      oauthConfigured,
      redirectUri: REDIRECT_URI,
      signedIn: Boolean(t),
      method: t?.method || null,
      tokenExpiresAt: t && !t.refreshToken ? t.expiresAt : null,
      columns: COLUMNS.map(({ key, label }) => ({ key, label })),
    });
  });

  const requireAuth = (req, res, next) => (req.session.tokens ? next() : res.status(401).json({ error: 'Not signed in.' }));

  const sendError = (res, e) => {
    const status = e instanceof GbpError && e.status >= 400 && e.status < 600 ? e.status : 502;
    res.status(status).json({ error: e.message });
  };

  app.get('/api/accounts', requireAuth, async (req, res) => {
    try {
      res.json(await walkAccounts({ getToken: tokenGetter(req), fetchImpl }));
    } catch (e) {
      sendError(res, e);
    }
  });

  app.get('/api/locations', requireAuth, async (req, res) => {
    const account = String(req.query.account || '');
    if (!/^accounts\/[0-9A-Za-z_-]+$/.test(account)) return res.status(400).json({ error: 'account must look like accounts/123' });
    const keys = String(req.query.fields || '').split(',').filter(Boolean);
    try {
      const locations = await listLocations({ getToken: tokenGetter(req), fetchImpl }, account, readMaskFor(keys));
      res.json({ account, count: locations.length, locations });
    } catch (e) {
      sendError(res, e);
    }
  });

  return { app, BASE_URL, REDIRECT_URI, oauthConfigured };
}

// Start the server when run directly (not when imported by tests).
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { app, BASE_URL, REDIRECT_URI, oauthConfigured } = createApp();
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || '127.0.0.1';
  app.listen(port, host, () => {
    console.log(`GBPReader running on http://${host}:${port}  (open ${BASE_URL})`);
    if (oauthConfigured) console.log(`Google sign-in redirect URI: ${REDIRECT_URI}`);
    else console.log('Google sign-in is not configured; only "paste an access token" will work. See README.md.');
  });
}

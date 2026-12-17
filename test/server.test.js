import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';

// Starts the app on a random port with a fake Google behind it.
async function start(env, googleHandler) {
  const fetchImpl = async (url, opts) => {
    const r = await googleHandler(new URL(url), opts);
    return { ok: r.status < 300, status: r.status, headers: new Map(), json: async () => r.body };
  };
  const { app } = createApp({ SESSION_SECRET: 'test', ...env }, { fetchImpl });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = '';
  const req = async (path, opts = {}) => {
    const res = await fetch(base + path, { redirect: 'manual', ...opts, headers: { ...(opts.headers || {}), cookie } });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return res;
  };
  return { req, close: () => server.close() };
}

const SCOPE = 'https://www.googleapis.com/auth/business.manage';

test('status reports whether Google sign-in is configured', async () => {
  const s = await start({}, () => ({ status: 500, body: {} }));
  try {
    const st = await (await s.req('/api/status')).json();
    assert.equal(st.oauthConfigured, false);
    assert.equal(st.signedIn, false);
    assert.equal(st.redirectUri, 'http://localhost:3000/auth/callback');
    assert.equal((await s.req('/api/accounts')).status, 401);
    assert.equal((await s.req('/')).status, 200);
  } finally {
    s.close();
  }
});

test('Google sign-in redirect carries the business.manage scope and offline access', async () => {
  const s = await start({ GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'sec', BASE_URL: 'http://localhost:3000' }, () => ({ status: 500, body: {} }));
  try {
    const res = await s.req('/auth/google');
    assert.equal(res.status, 302);
    const u = new URL(res.headers.get('location'));
    assert.equal(u.host, 'accounts.google.com');
    assert.equal(u.searchParams.get('scope'), SCOPE);
    assert.equal(u.searchParams.get('access_type'), 'offline');
    assert.equal(u.searchParams.get('redirect_uri'), 'http://localhost:3000/auth/callback');
    // A callback with the wrong state is refused.
    const cb = await s.req('/auth/callback?code=x&state=wrong');
    assert.match(decodeURIComponent(cb.headers.get('location')), /state did not match/);
  } finally {
    s.close();
  }
});

test('pasted token flow: rejects a token without the scope, accepts one with it, then reads listings', async () => {
  let goodToken = false;
  const s = await start({}, (u, opts) => {
    if (u.host === 'oauth2.googleapis.com' && u.pathname === '/tokeninfo') {
      return goodToken ? { status: 200, body: { scope: SCOPE, expires_in: '3500' } } : { status: 200, body: { scope: 'openid email', expires_in: '3500' } };
    }
    assert.equal(opts.headers.Authorization, 'Bearer ya29.' + 'a'.repeat(40));
    if (u.pathname === '/v1/accounts') return { status: 200, body: { accounts: [{ name: 'accounts/20', accountName: 'Group A', type: 'LOCATION_GROUP' }] } };
    if (u.pathname === '/v1/accounts/20/locations') {
      assert.equal(u.searchParams.get('readMask'), 'name,title,phoneNumbers');
      return { status: 200, body: { locations: [{ name: 'locations/1', title: 'Shop', phoneNumbers: { primaryPhone: '1', additionalPhones: ['2'] } }] } };
    }
    return { status: 404, body: { error: { message: 'unexpected ' + u } } };
  });
  try {
    const token = 'ya29.' + 'a'.repeat(40);
    const post = () => s.req('/auth/token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accessToken: token }) });
    const bad = await post();
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /business\.manage/);

    goodToken = true;
    assert.equal((await post()).status, 200);
    const accounts = await (await s.req('/api/accounts')).json();
    assert.equal(accounts.accounts[0].accountName, 'Group A');
    const locs = await (await s.req('/api/locations?account=accounts/20&fields=business_name,primary_phone,additional_phone')).json();
    assert.equal(locs.count, 1);
    assert.deepEqual(locs.locations[0].phoneNumbers.additionalPhones, ['2']);
    assert.equal((await s.req('/api/locations?account=../../x')).status, 400);
  } finally {
    s.close();
  }
});

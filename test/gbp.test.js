import test from 'node:test';
import assert from 'node:assert/strict';
import { walkAccounts, listLocations, gbpGet, GbpError, isZeroQuota } from '../src/gbp.js';

// Fake fetch: routes by URL to handler(url) -> { status, body, headers }
function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url: String(url), opts });
    const r = await handler(new URL(url));
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      headers: new Map(Object.entries(r.headers || {})),
      json: async () => r.body,
    };
  };
  fn.calls = calls;
  return fn;
}

const ctx = (fetchImpl) => ({ getToken: async () => 'tok', fetchImpl, sleep: async () => {} });

test('walkAccounts follows pages and finds location groups under the agency organization', async () => {
  const f = fakeFetch((u) => {
    const parent = u.searchParams.get('parentAccount');
    const page = u.searchParams.get('pageToken');
    if (!parent && !page)
      return { status: 200, body: { accounts: [{ name: 'accounts/1', accountName: 'Me', type: 'PERSONAL' }], nextPageToken: 'p2' } };
    if (!parent && page === 'p2')
      return { status: 200, body: { accounts: [{ name: 'accounts/9', accountName: 'Agency', type: 'ORGANIZATION' }] } };
    if (parent === 'accounts/9')
      return {
        status: 200,
        body: {
          accounts: [
            { name: 'accounts/20', accountName: 'Group A', type: 'LOCATION_GROUP' },
            { name: 'accounts/30', accountName: 'Team', type: 'USER_GROUP' },
          ],
        },
      };
    if (parent === 'accounts/30')
      return { status: 200, body: { accounts: [{ name: 'accounts/21', accountName: 'Group B', type: 'LOCATION_GROUP' }, { name: 'accounts/20', accountName: 'Group A', type: 'LOCATION_GROUP' }] } };
    return { status: 404, body: { error: { message: 'nope' } } };
  });

  const { accounts, warnings } = await walkAccounts(ctx(f));
  assert.deepEqual(accounts.map((a) => a.name), ['accounts/1', 'accounts/9', 'accounts/20', 'accounts/30', 'accounts/21']);
  assert.equal(accounts.find((a) => a.name === 'accounts/21').parentName, 'Team');
  assert.equal(warnings.length, 0);
  assert.ok(f.calls.every((c) => c.opts.headers.Authorization === 'Bearer tok'));
  assert.ok(f.calls.every((c) => new URL(c.url).searchParams.get('pageSize') === '20'));
});

test('walkAccounts turns a failure listing one parent into a warning', async () => {
  const f = fakeFetch((u) => {
    if (!u.searchParams.get('parentAccount')) return { status: 200, body: { accounts: [{ name: 'accounts/9', accountName: 'Agency', type: 'ORGANIZATION' }] } };
    return { status: 403, body: { error: { message: 'The caller does not have permission', status: 'PERMISSION_DENIED' } } };
  });
  const { accounts, warnings } = await walkAccounts(ctx(f));
  assert.equal(accounts.length, 1);
  assert.match(warnings[0], /Agency/);
});

test('listLocations pages through with readMask and pageSize 100', async () => {
  const f = fakeFetch((u) => {
    assert.equal(u.pathname, '/v1/accounts/20/locations');
    assert.equal(u.searchParams.get('readMask'), 'name,title,phoneNumbers');
    assert.equal(u.searchParams.get('pageSize'), '100');
    if (!u.searchParams.get('pageToken'))
      return { status: 200, body: { locations: [{ name: 'locations/1' }, { name: 'locations/2' }], nextPageToken: 'n' } };
    return { status: 200, body: { locations: [{ name: 'locations/3' }] } };
  });
  const locs = await listLocations(ctx(f), 'accounts/20', 'name,title,phoneNumbers');
  assert.deepEqual(locs.map((l) => l.name), ['locations/1', 'locations/2', 'locations/3']);
});

test('listLocations rejects a malformed account name without calling Google', async () => {
  const f = fakeFetch(() => ({ status: 200, body: {} }));
  await assert.rejects(listLocations(ctx(f), 'accounts/1/../x', 'name'), GbpError);
  assert.equal(f.calls.length, 0);
});

test('gbpGet retries 429 using Retry-After, then succeeds', async () => {
  let n = 0;
  const waits = [];
  const f = fakeFetch(() => (++n < 3 ? { status: 429, headers: { 'retry-after': '7' }, body: { error: { message: 'slow down' } } } : { status: 200, body: { ok: 1 } }));
  const out = await gbpGet('https://example.test/x', { getToken: async () => 't', fetchImpl: f, sleep: async (ms) => waits.push(ms) });
  assert.deepEqual(out, { ok: 1 });
  assert.deepEqual(waits, [7000, 7000]);
});

test('gbpGet does not retry when the project quota is zero, and explains why', async () => {
  const body = {
    error: {
      code: 429,
      message: "Quota exceeded for quota metric 'Requests' and limit 'Requests per minute'",
      status: 'RESOURCE_EXHAUSTED',
      details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'RATE_LIMIT_EXCEEDED', metadata: { quota_limit_value: '0' } }],
    },
  };
  assert.ok(isZeroQuota(body));
  const f = fakeFetch(() => ({ status: 429, body }));
  await assert.rejects(gbpGet('https://mybusinessaccountmanagement.googleapis.com/v1/accounts', ctx(f)), (e) => {
    assert.equal(e.status, 429);
    assert.match(e.message, /quota is 0/);
    return true;
  });
  assert.equal(f.calls.length, 1);
});

test('gbpGet gives up after maxRetries on repeated 503', async () => {
  const f = fakeFetch(() => ({ status: 503, body: { error: { message: 'backend' } } }));
  await assert.rejects(gbpGet('https://example.test/y', { ...ctx(f), maxRetries: 2 }), /backend/);
  assert.equal(f.calls.length, 3);
});

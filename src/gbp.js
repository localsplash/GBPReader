// Small client for the two Google Business Profile APIs this app needs:
//   - My Business Account Management API  (accounts, location groups)
//   - My Business Business Information API (locations / listings)
// Docs:
//   https://developers.google.com/my-business/reference/accountmanagement/rest/v1/accounts/list
//   https://developers.google.com/my-business/reference/businessinformation/rest/v1/accounts.locations/list

export const ACCOUNTS_URL = 'https://mybusinessaccountmanagement.googleapis.com/v1/accounts';
export const BUSINESS_INFO_BASE = 'https://mybusinessbusinessinformation.googleapis.com/v1';

const ACCOUNTS_PAGE_SIZE = 20; // API maximum
const LOCATIONS_PAGE_SIZE = 100; // API maximum

// Account types that can hold other accounts (location groups) under them.
const PARENT_TYPES = new Set(['ORGANIZATION', 'USER_GROUP']);

export class GbpError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = 'GbpError';
    this.status = status;
    this.body = body;
  }
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// True when Google says the project's quota for this API is zero, which is
// what you get before Google approves GBP API access for the Cloud project.
// Retrying never helps in that case.
export function isZeroQuota(body) {
  const details = body?.error?.details || [];
  return details.some((d) => d?.metadata?.quota_limit_value === '0');
}

function explain(status, body, url) {
  const err = body?.error || {};
  const googleMsg = err.message || `HTTP ${status}`;
  const api = url.includes('mybusinessaccountmanagement')
    ? 'My Business Account Management API'
    : 'My Business Business Information API';

  if (isZeroQuota(body)) {
    return `${api}: the Cloud project's quota is 0. Google has not approved GBP API access for the project that owns this OAuth client, or the API is enabled in a different project. (${googleMsg})`;
  }
  if (status === 401) {
    return `Google rejected the sign-in (it may have expired). Sign in again. (${googleMsg})`;
  }
  if (status === 403 && (err.status === 'PERMISSION_DENIED') && /has not been used|is disabled/i.test(googleMsg)) {
    return `${api} is not enabled in the Cloud project. Enable it in Google Cloud Console, wait a few minutes, then retry. (${googleMsg})`;
  }
  if (status === 403) {
    return `Permission denied by Google for this request. (${googleMsg})`;
  }
  if (status === 429) {
    return `Google's rate limit was still exceeded after several retries. Wait a minute and try again. (${googleMsg})`;
  }
  return googleMsg;
}

/**
 * GET a Google API URL with the caller's OAuth token.
 * Retries 429 and 5xx responses with exponential backoff (honours Retry-After).
 *
 * ctx = { getToken: async () => string, fetchImpl?, sleep?, maxRetries? }
 */
export async function gbpGet(url, ctx) {
  const fetchImpl = ctx.fetchImpl || fetch;
  const sleep = ctx.sleep || defaultSleep;
  const maxRetries = ctx.maxRetries ?? 5;

  for (let attempt = 0; ; attempt++) {
    const token = await ctx.getToken();
    let res;
    try {
      res = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
    } catch (networkErr) {
      if (attempt < maxRetries) {
        await sleep(backoffMs(attempt));
        continue;
      }
      throw new GbpError(`Could not reach Google: ${networkErr.message}`, 0, null);
    }

    if (res.ok) return res.json();

    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }

    const retryable = (res.status === 429 || res.status >= 500) && !isZeroQuota(body);
    if (retryable && attempt < maxRetries) {
      const retryAfter = Number(res.headers?.get?.('retry-after'));
      const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : backoffMs(attempt);
      await sleep(Math.min(wait, 60_000));
      continue;
    }
    throw new GbpError(explain(res.status, body, url), res.status, body);
  }
}

function backoffMs(attempt) {
  // 1s, 2s, 4s, 8s, 16s ... plus up to 500ms jitter
  return Math.min(1000 * 2 ** attempt, 32_000) + Math.floor(Math.random() * 500);
}

function withQuery(base, params) {
  const u = new URL(base);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, v);
  }
  return u.toString();
}

/** All pages of accounts.list for one parent (or for the signed-in user when parentAccount is empty). */
export async function listAccounts(ctx, { parentAccount, filter } = {}) {
  const out = [];
  let pageToken;
  do {
    const url = withQuery(ACCOUNTS_URL, { pageSize: ACCOUNTS_PAGE_SIZE, parentAccount, filter, pageToken });
    const data = await gbpGet(url, ctx);
    out.push(...(data.accounts || []));
    pageToken = data.nextPageToken;
  } while (pageToken);
  return out;
}

function summarizeAccount(a, parent) {
  return {
    name: a.name, // "accounts/123"
    id: (a.name || '').split('/')[1] || '',
    accountName: a.accountName || '',
    type: a.type || 'ACCOUNT_TYPE_UNSPECIFIED',
    role: a.role || '',
    accountNumber: a.accountNumber || '',
    parent: parent ? parent.name : '',
    parentName: parent ? parent.accountName || '' : '',
  };
}

/**
 * Every account the signed-in user can reach: the accounts returned for the
 * user, plus (recursively) the accounts directly under each organization or
 * user group. Location groups found under an agency organization show up here.
 * Errors listing one parent's children become warnings, not failures.
 */
export async function walkAccounts(ctx) {
  const top = await listAccounts(ctx);
  const byName = new Map();
  const queue = [];
  const warnings = [];

  const add = (a, parent) => {
    if (!a?.name || byName.has(a.name)) return;
    const s = summarizeAccount(a, parent);
    byName.set(a.name, s);
    queue.push(s);
  };

  top.forEach((a) => add(a, null));

  while (queue.length) {
    const acct = queue.shift();
    if (!PARENT_TYPES.has(acct.type)) continue;
    try {
      const children = await listAccounts(ctx, { parentAccount: acct.name });
      children.forEach((c) => add(c, acct));
    } catch (e) {
      warnings.push(`Could not list accounts under "${acct.accountName}" (${acct.name}): ${e.message}`);
    }
  }

  return { accounts: [...byName.values()], warnings };
}

/** All pages of accounts.locations.list for one account (location group). */
export async function listLocations(ctx, accountName, readMask, { onPage } = {}) {
  if (!/^accounts\/[^/]+$/.test(accountName)) throw new GbpError(`Bad account name: ${accountName}`, 400, null);
  const out = [];
  let pageToken;
  do {
    const url = withQuery(`${BUSINESS_INFO_BASE}/${accountName}/locations`, {
      pageSize: LOCATIONS_PAGE_SIZE,
      readMask,
      pageToken,
    });
    const data = await gbpGet(url, ctx);
    out.push(...(data.locations || []));
    pageToken = data.nextPageToken;
    if (onPage) onPage(out.length);
  } while (pageToken);
  return out;
}

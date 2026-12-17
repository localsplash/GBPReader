import { COLUMNS, DEFAULT_COLUMNS, buildTable, toCsv } from './columns.js';

const $ = (sel) => document.querySelector(sel);
const MAX_ROWS_SHOWN = 2000;

const state = {
  accounts: [],
  items: [], // [{ location, account }]
  columns: [],
  stop: false,
};

function showError(msg) {
  const el = $('#error');
  el.textContent = msg || '';
  el.hidden = !msg;
}

async function api(url, opts) {
  const res = await fetch(url, { credentials: 'same-origin', ...opts });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (HTTP ${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function el(tag, text) {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = text;
  return e;
}

// ---- sign in ---------------------------------------------------------------

async function init() {
  const params = new URLSearchParams(location.search);
  if (params.get('error')) {
    showError(`Sign-in failed: ${params.get('error')}`);
    history.replaceState(null, '', '/');
  }

  const status = await api('/api/status');
  if (!status.signedIn) {
    $('#signin').hidden = false;
    $('#oauthBox').hidden = !status.oauthConfigured;
    $('#oauthMissing').hidden = status.oauthConfigured;
    if (!status.oauthConfigured) $('#tokenBox').open = true;
    return;
  }

  $('#who').hidden = false;
  $('#whoText').textContent =
    status.method === 'oauth'
      ? 'Signed in with Google'
      : `Using a pasted token (expires ${new Date(status.tokenExpiresAt).toLocaleTimeString()})`;
  $('#accountsStep').hidden = false;
  renderColumnPicker();
  findAccounts();
}

$('#tokenForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  showError('');
  try {
    await api('/auth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessToken: $('#tokenInput').value }),
    });
    location.reload();
  } catch (err) {
    showError(err.message);
  }
});

$('#logout').addEventListener('click', async () => {
  await api('/auth/logout', { method: 'POST' }).catch(() => {});
  location.href = '/';
});

// ---- accounts ----------------------------------------------------------------

async function findAccounts() {
  showError('');
  $('#findAccounts').disabled = true;
  $('#accountsMsg').textContent = 'Asking Google for your accounts and location groups…';
  try {
    const { accounts, warnings } = await api('/api/accounts');
    state.accounts = accounts;
    renderAccounts(accounts, warnings);
    const groups = accounts.filter((a) => a.type === 'LOCATION_GROUP').length;
    $('#accountsMsg').textContent = `${accounts.length} accounts found, ${groups} of them location groups.`;
    $('#columnsStep').hidden = false;
  } catch (err) {
    $('#accountsMsg').textContent = '';
    showError(err.message);
    if (err.status === 401) setTimeout(() => (location.href = '/'), 3000);
  } finally {
    $('#findAccounts').disabled = false;
  }
}
$('#findAccounts').addEventListener('click', findAccounts);

function renderAccounts(accounts, warnings) {
  const tbody = $('#accountsTable tbody');
  tbody.replaceChildren();
  for (const a of accounts) {
    const tr = el('tr');
    const td = el('td');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.value = a.name;
    // Listings live in location groups (and sometimes directly in a personal account).
    cb.checked = a.type === 'LOCATION_GROUP' || a.type === 'PERSONAL';
    td.append(cb);
    tr.append(td, el('td', a.accountName), el('td', a.type), el('td', a.id), el('td', a.parentName));
    tbody.append(tr);
  }
  const ul = $('#accountWarnings');
  ul.replaceChildren(...(warnings || []).map((w) => el('li', w)));
  $('#accountsWrap').hidden = false;
}

document.querySelectorAll('[data-select]').forEach((b) =>
  b.addEventListener('click', () => {
    const mode = b.dataset.select;
    document.querySelectorAll('#accountsTable tbody input').forEach((cb) => {
      const acct = state.accounts.find((a) => a.name === cb.value);
      cb.checked = mode === 'all' ? true : mode === 'none' ? false : acct?.type === 'LOCATION_GROUP';
    });
  }),
);

// ---- columns -------------------------------------------------------------------

function renderColumnPicker() {
  const box = $('#columnPicker');
  box.replaceChildren();
  for (const c of COLUMNS) {
    const label = el('label');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.value = c.key;
    cb.checked = DEFAULT_COLUMNS.includes(c.key);
    cb.addEventListener('change', () => {
      state.columns = selectedColumns();
      if (state.items.length) renderResults();
    });
    label.append(cb, ' ', c.label);
    box.append(label);
  }
  state.columns = selectedColumns();
}

const selectedColumns = () => [...document.querySelectorAll('#columnPicker input:checked')].map((c) => c.value);

// ---- load listings -----------------------------------------------------------

$('#loadListings').addEventListener('click', async () => {
  showError('');
  const chosen = [...document.querySelectorAll('#accountsTable tbody input:checked')]
    .map((cb) => state.accounts.find((a) => a.name === cb.value))
    .filter(Boolean);
  if (!chosen.length) return showError('Pick at least one account or location group.');
  // Ask Google for every field the picker offers, so changing columns later doesn't need a reload.
  const allKeys = COLUMNS.map((c) => c.key);

  state.items = [];
  state.stop = false;
  const seen = new Map(); // location name -> item
  const warnings = [];
  $('#loadWarnings').replaceChildren();
  $('#loadListings').disabled = true;
  $('#stopLoad').hidden = false;

  for (let i = 0; i < chosen.length && !state.stop; i++) {
    const acct = chosen[i];
    $('#progress').textContent = `Reading ${i + 1} of ${chosen.length}: ${acct.accountName}… (${seen.size} listings so far)`;
    try {
      const q = new URLSearchParams({ account: acct.name, fields: allKeys.join(',') });
      const { locations } = await api(`/api/locations?${q}`);
      for (const loc of locations) {
        const prior = seen.get(loc.name);
        if (prior) {
          // Same listing visible through more than one group: keep one row, list every group.
          if (!prior.account.accountName.split(' | ').includes(acct.accountName)) {
            prior.account = { ...prior.account, accountName: `${prior.account.accountName} | ${acct.accountName}` };
          }
          continue;
        }
        const item = { location: loc, account: acct };
        seen.set(loc.name, item);
        state.items.push(item);
      }
    } catch (err) {
      warnings.push(`${acct.accountName} (${acct.name}): ${err.message}`);
      $('#loadWarnings').replaceChildren(...warnings.map((w) => el('li', w)));
      if (err.status === 401) break;
    }
    if (state.items.length) renderResults();
  }

  $('#progress').textContent = `${state.stop ? 'Stopped. ' : 'Done. '}${state.items.length} listings from ${chosen.length} accounts${
    warnings.length ? `, ${warnings.length} with errors (below)` : ''
  }.`;
  $('#loadListings').disabled = false;
  $('#stopLoad').hidden = true;
  renderResults();
});

$('#stopLoad').addEventListener('click', () => {
  state.stop = true;
});

// ---- results ------------------------------------------------------------------

function filteredItems() {
  const only = $('#onlyAdditional').checked;
  const needle = $('#search').value.trim().toLowerCase();
  return state.items.filter((it) => {
    if (only && !(it.location.phoneNumbers?.additionalPhones || []).length) return false;
    if (!needle) return true;
    return JSON.stringify(it.location).toLowerCase().includes(needle) || it.account.accountName.toLowerCase().includes(needle);
  });
}

function renderResults() {
  $('#resultsStep').hidden = false;
  const items = filteredItems();
  const { headers, rows } = buildTable(items, state.columns);
  $('#resultsTable thead').replaceChildren(
    (() => {
      const tr = el('tr');
      headers.forEach((h) => tr.append(el('th', h)));
      return tr;
    })(),
  );
  const tbody = $('#resultsTable tbody');
  tbody.replaceChildren(
    ...rows.slice(0, MAX_ROWS_SHOWN).map((r) => {
      const tr = el('tr');
      r.forEach((v) => tr.append(el('td', v)));
      return tr;
    }),
  );
  $('#resultCount').textContent =
    rows.length > MAX_ROWS_SHOWN
      ? `${rows.length} rows (showing the first ${MAX_ROWS_SHOWN}; the CSV has all of them)`
      : `${rows.length} rows`;
}

$('#onlyAdditional').addEventListener('change', renderResults);
$('#search').addEventListener('input', renderResults);

$('#downloadCsv').addEventListener('click', () => {
  const { headers, rows } = buildTable(filteredItems(), state.columns);
  const blob = new Blob(['\uFEFF' + toCsv(headers, rows)], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `gbp-listings-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

init().catch((err) => showError(err.message));

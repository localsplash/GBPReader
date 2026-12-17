// Column definitions, shared by the browser (table + CSV) and the server
// (which builds the Google readMask from the columns you pick).
//
// key:      CSV header / internal id
// label:    shown in the column picker
// mask:     Location fields Google must return for this column (readMask)
// value:    (location, account) => string
// expand:   for list values; the column becomes key_1, key_2, ... as needed

const addr = (l) => l.storefrontAddress || {};

export const COLUMNS = [
  { key: 'account_name', label: 'Group / account name', mask: [], value: (l, a) => a?.accountName || '' },
  { key: 'account_id', label: 'Group / account ID', mask: [], value: (l, a) => a?.name || '' },
  { key: 'location_id', label: 'Location ID', mask: ['name'], value: (l) => l.name || '' },
  { key: 'store_code', label: 'Store code', mask: ['storeCode'], value: (l) => l.storeCode || '' },
  { key: 'business_name', label: 'Business name', mask: ['title'], value: (l) => l.title || '' },
  { key: 'primary_phone', label: 'Primary phone', mask: ['phoneNumbers'], value: (l) => l.phoneNumbers?.primaryPhone || '' },
  {
    key: 'additional_phone',
    label: 'Additional phones (one column each)',
    mask: ['phoneNumbers'],
    expand: (l) => l.phoneNumbers?.additionalPhones || [],
  },
  { key: 'address_lines', label: 'Street address', mask: ['storefrontAddress'], value: (l) => (addr(l).addressLines || []).join(', ') },
  { key: 'city', label: 'City', mask: ['storefrontAddress'], value: (l) => addr(l).locality || '' },
  { key: 'state', label: 'State / region', mask: ['storefrontAddress'], value: (l) => addr(l).administrativeArea || '' },
  { key: 'postal_code', label: 'Postal code', mask: ['storefrontAddress'], value: (l) => addr(l).postalCode || '' },
  { key: 'country', label: 'Country', mask: ['storefrontAddress'], value: (l) => addr(l).regionCode || '' },
  { key: 'website', label: 'Website', mask: ['websiteUri'], value: (l) => l.websiteUri || '' },
  {
    key: 'primary_category',
    label: 'Primary category',
    mask: ['categories'],
    value: (l) => l.categories?.primaryCategory?.displayName || '',
  },
  { key: 'open_status', label: 'Open status', mask: ['openInfo'], value: (l) => l.openInfo?.status || '' },
  { key: 'labels', label: 'Labels', mask: ['labels'], value: (l) => (l.labels || []).join('; ') },
  { key: 'place_id', label: 'Google Place ID', mask: ['metadata'], value: (l) => l.metadata?.placeId || '' },
  { key: 'maps_url', label: 'Google Maps link', mask: ['metadata'], value: (l) => l.metadata?.mapsUri || '' },
];

export const DEFAULT_COLUMNS = ['account_name', 'business_name', 'primary_phone', 'additional_phone'];

// Always requested so rows can be de-duplicated and named.
const ALWAYS_MASK = ['name', 'title'];

export function columnsByKey(keys) {
  const wanted = new Set(keys);
  return COLUMNS.filter((c) => wanted.has(c.key));
}

/** Comma-separated readMask for the chosen column keys. */
export function readMaskFor(keys) {
  const fields = new Set(ALWAYS_MASK);
  for (const c of columnsByKey(keys)) c.mask.forEach((m) => fields.add(m));
  return [...fields].join(',');
}

/**
 * Turn locations into { headers, rows } for the chosen columns.
 * items: [{ location, account }] ; expanded columns get as many slots as the
 * longest list among the items (at least 1, so the column is always present).
 */
export function buildTable(items, keys) {
  const cols = columnsByKey(keys);
  const widths = new Map();
  for (const c of cols) {
    if (!c.expand) continue;
    let max = 1;
    for (const it of items) max = Math.max(max, c.expand(it.location, it.account).length);
    widths.set(c.key, max);
  }

  const headers = [];
  for (const c of cols) {
    if (c.expand) for (let i = 1; i <= widths.get(c.key); i++) headers.push(`${c.key}_${i}`);
    else headers.push(c.key);
  }

  const rows = items.map((it) => {
    const row = [];
    for (const c of cols) {
      if (c.expand) {
        const vals = c.expand(it.location, it.account);
        for (let i = 0; i < widths.get(c.key); i++) row.push(vals[i] ?? '');
      } else {
        row.push(String(c.value(it.location, it.account) ?? ''));
      }
    }
    return row;
  });

  return { headers, rows };
}

/** RFC 4180 CSV. Cells that start with = + - @ get a leading ' so spreadsheets don't run them as formulas. */
export function toCsv(headers, rows) {
  const cell = (v) => {
    let s = String(v ?? '');
    if (/^[=+\-@\t\r]/.test(s) && !/^[+\-]?[\d\s().-]+$/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [headers, ...rows].map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

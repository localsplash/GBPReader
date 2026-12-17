import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTable, readMaskFor, toCsv, DEFAULT_COLUMNS } from '../public/columns.js';

const group = { name: 'accounts/20', accountName: 'Group A' };
const items = [
  {
    account: group,
    location: {
      name: 'locations/1',
      title: 'Joe\'s "Best" Plumbing, Inc.',
      phoneNumbers: { primaryPhone: '(555) 010-1111', additionalPhones: ['(555) 010-2222', '+1 555-010-3333'] },
    },
  },
  { account: group, location: { name: 'locations/2', title: 'No Extra Phone', phoneNumbers: { primaryPhone: '555-010-4444' } } },
  { account: group, location: { name: 'locations/3', title: 'No Phones At All' } },
];

test('default columns give name, primary phone and one column per additional phone', () => {
  const { headers, rows } = buildTable(items, DEFAULT_COLUMNS);
  assert.deepEqual(headers, ['account_name', 'business_name', 'primary_phone', 'additional_phone_1', 'additional_phone_2']);
  assert.deepEqual(rows[0], ['Group A', 'Joe\'s "Best" Plumbing, Inc.', '(555) 010-1111', '(555) 010-2222', '+1 555-010-3333']);
  assert.deepEqual(rows[1], ['Group A', 'No Extra Phone', '555-010-4444', '', '']);
  assert.deepEqual(rows[2], ['Group A', 'No Phones At All', '', '', '']);
});

test('additional phone column is present even when no listing has one', () => {
  const { headers } = buildTable([items[1]], ['business_name', 'additional_phone']);
  assert.deepEqual(headers, ['business_name', 'additional_phone_1']);
});

test('readMask covers the picked columns and always includes name and title', () => {
  assert.equal(readMaskFor(['primary_phone', 'additional_phone']), 'name,title,phoneNumbers');
  assert.equal(readMaskFor(['city', 'state', 'place_id']), 'name,title,storefrontAddress,metadata');
  assert.equal(readMaskFor(['account_name', 'bogus']), 'name,title');
});

test('CSV escapes quotes and commas, keeps phone numbers, defuses formulas', () => {
  const csv = toCsv(['a', 'b', 'c'], [['Joe\'s "Best", Inc.', '+1 555-010-3333', '=HYPERLINK("x")']]);
  assert.equal(csv, 'a,b,c\r\n"Joe\'s ""Best"", Inc.",+1 555-010-3333,"\'=HYPERLINK(""x"")"\r\n');
});

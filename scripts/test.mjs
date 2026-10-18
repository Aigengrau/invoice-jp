#!/usr/bin/env node
/**
 * Unit tests.  node scripts/test.mjs
 *
 * The statutory rules are the specification, so the tests read like one: each
 * says which rule it is checking. Where a rule has a boundary — a date, a
 * threshold, a rounding step — the test sits ON the boundary, because that is
 * the only place these things break.
 */

import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, join } from 'node:path';
import {
  validateRegistration, checkDigit, fromBase, normalise, RegistrationError,
} from '../src/registration.mjs';
import {
  calculateTax, calculateTaxPerLine, compareRounding, verifyDeclaredTax, ROUNDING, TaxError,
} from '../src/tax.mjs';
import { validateInvoice, creditFor, SIMPLIFIED_TRADES } from '../src/validate.mjs';
import {
  creditableProportion, creditableTax, boundaryWarning, SCHEDULE, TransitionalError,
} from '../src/transitional.mjs';
import { checkStorage, MINIMUM_COMPLIANT, SMALL_BUSINESS_SALES_LIMIT } from '../src/denshocho.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = join(ROOT, 'fixtures');

let passed = 0, failed = 0;
const failures = [];
let group = '';
const describe = (n) => { group = n; console.log(`\n${n}`); };
const it = (n, fn) => {
  try { fn(); passed++; console.log(`  ✓ ${n}`); }
  catch (e) { failed++; failures.push({ group, n, m: e.message }); console.log(`  ✗ ${n}\n      ${e.message}`); }
};
const assert = (c, m) => { if (!c) throw new Error(m || 'assertion failed'); };
const eq = (a, b, m) => {
  const [x, y] = [JSON.stringify(a), JSON.stringify(b)];
  assert(x === y, m || `expected ${y}, got ${x}`);
};
const throws = (fn, re) => {
  try { fn(); } catch (e) {
    if (re && !re.test(e.message)) throw new Error(`wrong error: ${e.message}`);
    return;
  }
  throw new Error('expected a throw');
};
const load = async (name) => JSON.parse(await readFile(join(FIXTURES, name), 'utf8'));
const codes = (result) => result.problems.map((p) => p.code);

/* ── 登録番号 ───────────────────────────────────────────────────────────── */

describe('登録番号 — registration number');

it('computes the 法人番号 check digit, verified against the NTA\'s own number', () => {
  // 国税庁: 7000012050002. If this breaks, the algorithm is wrong, not the test.
  eq(checkDigit('000012050002'), 7);
  eq(fromBase('000012050002'), 'T7000012050002');
  assert(validateRegistration('T7000012050002').kind === 'corporate');
});

it('accepts a number whose check digit matches', () => {
  for (const base of ['000012050002', '010401000001', '123456789012']) {
    const number = fromBase(base);
    const r = validateRegistration(number);
    eq(r.kind, 'corporate', `${number} should verify`);
    assert(r.valid);
  }
});

it('catches a transposed digit, locally, with no lookup call', () => {
  // The entire reason to implement the check digit: a typo becomes an error at
  // data entry rather than at filing.
  const r = validateRegistration('T7000012050020');
  eq(r.kind, 'unverified');
  assert(/check digit does not match/.test(r.warnings[0]), r.warnings[0]);
});

it('does NOT reject a failed check digit outright — sole traders are not 法人番号', () => {
  // Rejecting it would lock out every 個人事業主, which is the kind of
  // overconfident validation that makes compliance software hated.
  const r = validateRegistration('T7000012050020');
  assert(r.valid, 'must stay usable');
  eq(r.errors.length, 0);
  assert(/個人事業主/.test(r.warnings[0]), 'the warning should explain why');
});

it('normalises full-width input, which is what a Japanese keyboard and Excel produce', () => {
  eq(normalise('Ｔ７００００１２０５０００２'), 'T7000012050002');
  eq(validateRegistration('Ｔ７００００１２０５０００２').kind, 'corporate');
});

it('normalises hyphens, spaces and ideographic space', () => {
  eq(validateRegistration('T7000-0120-50002').kind, 'corporate');
  eq(validateRegistration('　T7000012050002 ').kind, 'corporate');
});

it('names the specific defect rather than saying "invalid format"', () => {
  assert(/must begin with "T"/.test(validateRegistration('X7000012050002').errors.join()));
  assert(/13 digits/.test(validateRegistration('T700001205').errors.join()));
  assert(/digits only/.test(validateRegistration('T70000120500AB').errors.join()));
  assert(/missing/.test(validateRegistration('').errors.join()));
});

it('rejects a base that is not 12 digits', () => {
  throws(() => checkDigit('123'), /exactly 12 digits/);
});

/* ── 消費税 and the rounding rule ───────────────────────────────────────── */

describe('消費税 — the per-rate rounding rule');

const lines = (...specs) => specs.map(([quantity, unit_price, rate_category = 'standard'], i) =>
  ({ description: `line ${i + 1}`, quantity, unit_price, rate_category }));

it('rounds once per rate, not once per line', () => {
  // The documented worked example: 10% on three lines of 105 yen.
  //   per line: round(10.5) x 3 = 33   (not permitted)
  //   per rate: round(315 x 0.10) = 32 (correct)
  const three = lines([1, 105], [1, 105], [1, 105]);
  eq(calculateTax(three, { rounding: 'round' }).tax, 32);
  eq(calculateTaxPerLine(three, { rounding: 'round' }).tax, 33);
});

it('groups by rate and keeps 8% and 10% apart', () => {
  const mixed = lines([20, 450], [48, 105, 'reduced']);
  const result = calculateTax(mixed);
  eq(result.byRate.length, 2);
  // Highest rate first, so the standard rate reads at the top.
  eq(result.byRate[0].category, 'standard');
  eq(result.byRate[0].tax, 900);
  eq(result.byRate[1].tax, 403);  // floor(5040 x 0.08) = floor(403.2)
});

it('shows the gap between the two methods rather than asserting it', () => {
  // "It is only a few yen" is how this defect survives review.
  const nine = Array.from({ length: 9 }, () => [2, 999]);
  const cmp = compareRounding(lines(...nine));
  eq(cmp.correctTotal, 1798);
  eq(cmp.perLineTotal, 1791);
  eq(cmp.difference, -7);
  assert(cmp.differs);
});

it('reports no gap when there is none, without claiming the method is fine', () => {
  const cmp = compareRounding(lines([1, 1000]));
  eq(cmp.differs, false);
});

it('diagnoses a declared total that matches per-line rounding, specifically', () => {
  // The valuable diagnostic: not "your tax is wrong by 7 yen" but "you are
  // rounding per line".
  const invoice = {
    lines: lines(...Array.from({ length: 9 }, () => [2, 999])),
    tax_by_rate: [{ rate_category: 'standard', rate: 0.10, net: 17982, tax: 1791 }],
  };
  const issues = verifyDeclaredTax(invoice).issues;
  eq(issues[0].code, 'TAX_ROUNDED_PER_LINE');
  assert(/correct figure is ¥1798/.test(issues[0].message), issues[0].message);
});

it('reports a plain mismatch when the figure matches neither method', () => {
  const invoice = {
    lines: lines([1, 1000]),
    tax_by_rate: [{ rate_category: 'standard', rate: 0.10, tax: 42 }],
  };
  eq(verifyDeclaredTax(invoice).issues[0].code, 'TAX_MISMATCH');
});

it('flags a rate present on a line but absent from the breakdown', () => {
  const invoice = {
    lines: lines([1, 1000], [1, 500, 'reduced']),
    tax_by_rate: [{ rate_category: 'standard', rate: 0.10, tax: 100 }],
  };
  assert(codes({ problems: verifyDeclaredTax(invoice).issues }).includes('TAX_RATE_NOT_DECLARED'));
});

it('warns about a declared rate that no line uses', () => {
  const invoice = {
    lines: lines([1, 1000]),
    tax_by_rate: [
      { rate_category: 'standard', rate: 0.10, tax: 100 },
      { rate_category: 'reduced', rate: 0.08, tax: 0 },
    ],
  };
  const issue = verifyDeclaredTax(invoice).issues.find((i) => i.code === 'TAX_RATE_NOT_USED');
  assert(issue && issue.severity === 'warning');
});

it('handles 税込 pricing by extracting the tax, still once per rate', () => {
  // 1,100 inclusive at 10% → 100 tax, 1,000 net.
  const result = calculateTax(lines([1, 1100]), { taxInclusive: true });
  eq(result.byRate[0].tax, 100);
  eq(result.byRate[0].net, 1000);
  eq(result.gross, 1100);
});

it('offers all three rounding directions, and 四捨五入 is symmetric for credit notes', () => {
  eq(ROUNDING.floor(10.5), 10);
  eq(ROUNDING.ceil(10.1), 11);
  eq(ROUNDING.round(10.5), 11);
  // Math.round(-10.5) is -10, which is wrong for 四捨五入 on a negative amount.
  eq(ROUNDING.round(-10.5), -11);
});

it('rejects an unknown rate category or rounding mode instead of guessing', () => {
  throws(() => calculateTax([{ quantity: 1, unit_price: 1, rate_category: 'nope' }]), /unknown rate_category/);
  throws(() => calculateTax(lines([1, 1]), { rounding: 'nope' }), /unknown rounding mode/);
});

it('rejects a non-numeric amount rather than producing NaN tax', () => {
  throws(() => calculateTax([{ description: 'x', quantity: 'two', unit_price: 100 }]), /non-numeric/);
});

/* ── The six required items ─────────────────────────────────────────────── */

describe('適格請求書 — the six required items');

it('accepts a correct invoice mixing 8% and 10%', async () => {
  const result = validateInvoice(await load('valid.json'));
  assert(result.qualified, JSON.stringify(result.problems, null, 2));
  eq(result.errors, 0);
  assert(result.required.every((i) => i.ok));
});

it('rejects an invoice whose reduced-rate lines are not marked on the document', async () => {
  // Item 3's parenthetical, and the one that gets dropped: correct subtotals
  // do not satisfy it. The recipient loses their credit over a missing ※.
  const result = validateInvoice(await load('unmarked-reduced.json'));
  assert(!result.qualified);
  assert(codes(result).includes('REDUCED_RATE_NOT_MARKED'));
  eq(result.required.find((i) => i.item === 3).ok, false);
});

it('does not demand a mark when every line is at the standard rate', () => {
  const result = validateInvoice({
    date: '2026-10-18',
    issuer: { name: 'A', registration: 'T7000012050002' },
    recipient: { name: 'B' },
    lines: lines([1, 1000]),
    tax_by_rate: [{ rate_category: 'standard', rate: 0.10, net: 1000, tax: 100 }],
    total: 1100,
  });
  assert(!codes(result).includes('REDUCED_RATE_NOT_MARKED'));
  assert(result.qualified, JSON.stringify(result.problems));
});

it('catches the per-line rounding defect through the full validator', async () => {
  const result = validateInvoice(await load('rounded-per-line.json'));
  assert(!result.qualified);
  assert(codes(result).includes('TAX_ROUNDED_PER_LINE'));
  eq(result.required.find((i) => i.item === 5).ok, false);
});

it('reports every missing item at once, not one per round trip', async () => {
  const result = validateInvoice(await load('missing-items.json'));
  assert(!result.qualified);
  const found = codes(result);
  for (const expected of ['BAD_DATE', 'MISSING_RECIPIENT', 'INCOMPLETE_RATE_BREAKDOWN']) {
    assert(found.includes(expected), `expected ${expected}, got ${found.join(', ')}`);
  }
});

it('still normalises a full-width registration number inside a broken invoice', async () => {
  const result = validateInvoice(await load('missing-items.json'));
  eq(result.registration.normalised, 'T7000012050002');
  eq(result.registration.kind, 'corporate');
});

it('treats a bad check digit as a warning, so the invoice stays qualified', async () => {
  const result = validateInvoice(await load('bad-registration.json'));
  assert(result.qualified, 'a possible sole trader must not fail the invoice');
  assert(codes(result).includes('REGISTRATION_UNVERIFIED'));
});

it('requires a recipient on a full invoice', () => {
  const result = validateInvoice({
    date: '2026-10-18',
    issuer: { name: 'A', registration: 'T7000012050002' },
    lines: lines([1, 1000]),
    tax_by_rate: [{ rate_category: 'standard', rate: 0.10, net: 1000, tax: 100 }],
    total: 1100,
  });
  assert(codes(result).includes('MISSING_RECIPIENT'));
});

it('catches a total that disagrees with the lines', () => {
  const result = validateInvoice({
    date: '2026-10-18',
    issuer: { name: 'A', registration: 'T7000012050002' },
    recipient: { name: 'B' },
    lines: lines([1, 1000]),
    tax_by_rate: [{ rate_category: 'standard', rate: 0.10, net: 1000, tax: 100 }],
    total: 9999,
  });
  assert(codes(result).includes('TOTAL_MISMATCH'));
});

describe('適格簡易請求書 — the simplified form');

it('permits a retailer to omit the recipient and restate only the tax', async () => {
  const result = validateInvoice(await load('simplified-retail.json'));
  assert(result.qualified, JSON.stringify(result.problems, null, 2));
  assert(result.simplified);
});

it('refuses the simplified form to a trade not entitled to it', () => {
  const invoice = {
    date: '2026-10-18', simplified: true, trade: 'wholesale',
    issuer: { name: 'A', registration: 'T7000012050002' },
    lines: lines([1, 1000]),
    tax_by_rate: [{ rate_category: 'standard', tax: 100 }],
    total: 1100,
  };
  assert(codes(validateInvoice(invoice)).includes('SIMPLIFIED_NOT_PERMITTED'));
});

it('lists the entitled trades', () => {
  for (const trade of ['retail', 'taxi', 'parking', 'restaurant']) {
    assert(SIMPLIFIED_TRADES.includes(trade), `${trade} should be entitled`);
  }
});

it('still requires both rate and tax on a FULL invoice', () => {
  const invoice = {
    date: '2026-10-18',
    issuer: { name: 'A', registration: 'T7000012050002' },
    recipient: { name: 'B' },
    lines: lines([1, 1000]),
    tax_by_rate: [{ rate_category: 'standard', tax: 100 }], // no rate
    total: 1100,
  };
  assert(codes(validateInvoice(invoice)).includes('INCOMPLETE_RATE_BREAKDOWN'));
});

/* ── 経過措置 ───────────────────────────────────────────────────────────── */

describe('経過措置 — the transitional credit');

it('is 80% then 50% then nothing, exactly on the boundaries', () => {
  // A system that hard-codes 80% was right for three years and silently wrong
  // from 2026-10-01. The boundary is the whole test.
  eq(creditableProportion('2026-09-30').creditable, 0.80);
  eq(creditableProportion('2026-10-01').creditable, 0.50);
  eq(creditableProportion('2029-09-30').creditable, 0.50);
  eq(creditableProportion('2029-10-01').creditable, 0);
});

it('treats a date before the system started as fully creditable', () => {
  const r = creditableProportion('2023-09-30');
  eq(r.creditable, 1);
  assert(/before/.test(r.note));
});

it('covers every date from the system start onwards with no gap', () => {
  let cursor = SCHEDULE[0].from;
  for (const phase of SCHEDULE) {
    eq(phase.from, cursor, 'a gap or overlap between phases');
    if (phase.to) {
      const next = new Date(Date.parse(`${phase.to}T00:00:00Z`) + 86400000);
      cursor = next.toISOString().slice(0, 10);
    }
  }
});

it('gives a registered supplier the full credit regardless of date', () => {
  const r = creditableTax(1000, { date: '2029-12-31', registered: true });
  eq(r.creditable, 1000);
  eq(r.proportion, 1);
});

it('applies the haircut to an unregistered supplier', () => {
  const r = creditableTax(1000, { date: '2026-10-18', registered: false });
  eq(r.creditable, 500);
  eq(r.disallowed, 500);
});

it('warns around a phase boundary, because nothing errors on the day', () => {
  const before = boundaryWarning('2026-08-15');
  assert(before && /changes to 50%/.test(before.message), JSON.stringify(before));
  const after = boundaryWarning('2026-10-18');
  assert(after && /changed to 50%/.test(after.message), JSON.stringify(after));
  eq(boundaryWarning('2025-01-01'), null, 'no warning far from a boundary');
});

it('rejects a malformed date rather than guessing', () => {
  throws(() => creditableProportion('2026/10/18'), /YYYY-MM-DD/);
  throws(() => creditableTax('x', { date: '2026-10-18', registered: false }), /must be a number/);
});

it('tells the recipient what a non-qualified invoice is actually worth', async () => {
  const result = creditFor(await load('rounded-per-line.json'));
  assert(!result.qualified);
  // Not a qualified invoice, so the recipient is in the same position as
  // holding none — which is the number their ledger needs.
  assert(/not a qualified/.test(result.note), result.note);
  assert(result.creditable < result.tax);
});

/* ── 電子帳簿保存法 ─────────────────────────────────────────────────────── */

describe('電子帳簿保存法 — electronic storage');

it('fails a folder of PDFs on the search requirement', () => {
  // "We have the files in a folder" fails on exactly this point.
  const r = checkStorage({ capabilities: { display_and_print: true, searchable_fields: [] } });
  assert(!r.compliant);
  const found = r.problems.map((p) => p.code);
  assert(found.includes('SEARCH_FIELDS_MISSING'));
  assert(found.includes('NO_INTEGRITY_MEASURE'));
});

it('passes the documented minimum arrangement', () => {
  const r = checkStorage({ capabilities: MINIMUM_COMPLIANT });
  assert(r.compliant, JSON.stringify(r.problems, null, 2));
});

it('requires all three search fields, naming the missing ones in Japanese', () => {
  const r = checkStorage({
    capabilities: { ...MINIMUM_COMPLIANT, searchable_fields: ['date', 'amount'] },
  });
  assert(!r.compliant);
  const issue = r.problems.find((p) => p.code === 'SEARCH_FIELDS_MISSING');
  assert(/取引先/.test(issue.message), issue.message);
});

it('rejects the 事務処理規程 route without the document', () => {
  const r = checkStorage({
    capabilities: {
      written_procedures: true, display_and_print: true,
      searchable_fields: ['date', 'amount', 'counterparty'],
      range_search: true, combined_search: true,
    },
  });
  assert(r.problems.some((p) => p.code === 'PROCEDURES_NOT_DOCUMENTED'));
});

it('relieves a small business of range and combined search', () => {
  const capabilities = { ...MINIMUM_COMPLIANT, range_search: false, combined_search: false };
  assert(!checkStorage({ capabilities }).compliant, 'required above the threshold');
  const small = checkStorage({ capabilities, annualSales: SMALL_BUSINESS_SALES_LIMIT });
  assert(small.compliant, 'relieved at or below the threshold');
  assert(small.problems.some((p) => p.code === 'SMALL_BUSINESS_RELIEF'));
});

it('fails a record whose metadata was never captured, even on a good system', () => {
  // A searchable system cannot search what was never recorded.
  const r = checkStorage({
    capabilities: MINIMUM_COMPLIANT,
    record: { date: '2026-10-18', amount: 1100 },  // no counterparty
  });
  assert(!r.compliant);
  assert(r.problems.some((p) => p.code === 'RECORD_METADATA_MISSING'));
});

it('fails an amended record with no amendment history', () => {
  const r = checkStorage({
    capabilities: MINIMUM_COMPLIANT,
    record: { date: '2026-10-18', amount: 1100, counterparty: 'A', amended: true },
  });
  assert(r.problems.some((p) => p.code === 'AMENDMENT_NOT_LOGGED'));
});

it('fails a timestamp-based arrangement whose record has no timestamp', () => {
  const r = checkStorage({
    capabilities: {
      timestamp_on_receipt: true, display_and_print: true, system_documentation: 'x',
      searchable_fields: ['date', 'amount', 'counterparty'], range_search: true, combined_search: true,
    },
    record: { date: '2026-10-18', amount: 1100, counterparty: 'A' },
  });
  assert(r.problems.some((p) => p.code === 'TIMESTAMP_MISSING'));
});

/* ── Fixtures hold together ─────────────────────────────────────────────── */

describe('fixtures');

const fixtureFiles = (await readdir(FIXTURES)).filter((f) => f.endsWith('.json')).sort();

it('ships both passing and failing examples', () => {
  // A fixture set where everything passes demonstrates nothing.
  assert(fixtureFiles.length >= 5, `only ${fixtureFiles.length} fixtures`);
});

for (const file of fixtureFiles) {
  it(`${file} parses and validates without throwing`, async () => {
    const invoice = await load(file);
    assert(invoice._note, 'every fixture should say what it demonstrates');
    const result = validateInvoice(invoice);
    assert(typeof result.qualified === 'boolean');
  });
}

it('the qualified fixtures are qualified and the broken ones are not', async () => {
  const expectations = {
    'valid.json': true,
    'simplified-retail.json': true,
    'bad-registration.json': true,   // warning only
    'rounded-per-line.json': false,
    'unmarked-reduced.json': false,
    'missing-items.json': false,
  };
  for (const [file, expected] of Object.entries(expectations)) {
    const result = validateInvoice(await load(file));
    eq(result.qualified, expected,
      `${file}: expected qualified=${expected}; problems: ${codes(result).join(', ')}`);
  }
});

console.log(`\n${'─'.repeat(58)}`);
console.log(`${passed} passed, ${failed} failed`);
if (failed) {
  console.log('\nFailures:');
  for (const f of failures) console.log(`  ${f.group} › ${f.n}\n    ${f.m}`);
  process.exit(1);
}

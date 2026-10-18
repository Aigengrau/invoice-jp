/**
 * 適格請求書 — validating a qualified invoice.
 *
 * The statute requires six items (消費税法 57条の4第1項). An invoice missing
 * any of them is not a qualified invoice, which means the RECIPIENT loses
 * their purchase tax credit — so the cost of getting this wrong falls on your
 * customer, who will notice.
 *
 *   1  issuer name and 登録番号
 *   2  transaction date (取引年月日)
 *   3  description of what was supplied, flagging 軽減税率 items
 *   4  per-rate subtotals and the rate applied
 *   5  per-rate consumption tax amounts
 *   6  recipient name
 *
 * Item 3's parenthetical is the one that gets dropped: when an invoice mixes
 * 8% and 10% lines, the reduced-rate ones must be *marked as such* on the
 * document — a symbol with a legend is the usual way. A correct subtotal does
 * not satisfy it.
 *
 * 適格簡易請求書 (簡易インボイス) is the relaxed form available to retail,
 * taxi, parking and similar trades: the recipient name may be omitted, and
 * either the rate or the tax amount suffices rather than both.
 *
 * Nothing here is tax advice. See the README.
 */

import { validateRegistration } from './registration.mjs';
import { verifyDeclaredTax, RATE_LABELS, lineNet } from './tax.mjs';
import { creditableTax, boundaryWarning } from './transitional.mjs';

/** Trades permitted to issue the simplified form (消費税法施行令 70条の11). */
export const SIMPLIFIED_TRADES = [
  'retail', 'restaurant', 'photography', 'travel',
  'taxi', 'parking', 'repair',
];

const problem = (severity, code, message, extra = {}) => ({ severity, code, message, ...extra });
const isIsoDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s ?? ''));
const present = (v) => String(v ?? '').trim().length > 0;

/**
 * Validates an invoice.
 *
 * Returns every problem found rather than the first — somebody fixing an
 * invoice template wants the whole list, not one round trip per defect.
 */
export function validateInvoice(invoice, { rounding = 'floor', today = null } = {}) {
  const problems = [];
  const simplified = Boolean(invoice?.simplified);

  if (!invoice || typeof invoice !== 'object') {
    return { ok: false, qualified: false, problems: [problem('error', 'NOT_AN_INVOICE', 'invoice must be an object')] };
  }

  /* ── 1. Issuer and 登録番号 ───────────────────────────────────────────── */

  if (!present(invoice.issuer?.name)) {
    problems.push(problem('error', 'MISSING_ISSUER_NAME',
      '① issuer name (適格請求書発行事業者の氏名または名称) is required'));
  }

  const registration = validateRegistration(invoice.issuer?.registration);
  if (!registration.valid) {
    problems.push(problem('error', 'INVALID_REGISTRATION',
      `① 登録番号: ${registration.errors.join('; ')}`, { registration }));
  }
  for (const warning of registration.warnings) {
    problems.push(problem('warning', 'REGISTRATION_UNVERIFIED', `① 登録番号: ${warning}`, { registration }));
  }

  if (simplified && !SIMPLIFIED_TRADES.includes(invoice.trade)) {
    problems.push(problem('error', 'SIMPLIFIED_NOT_PERMITTED',
      `簡易インボイス is only available to ${SIMPLIFIED_TRADES.join(', ')} — ` +
      `"${invoice.trade ?? 'unspecified'}" must issue a full 適格請求書`));
  }

  /* ── 2. Transaction date ─────────────────────────────────────────────── */

  if (!present(invoice.date)) {
    problems.push(problem('error', 'MISSING_DATE', '② transaction date (取引年月日) is required'));
  } else if (!isIsoDate(invoice.date)) {
    problems.push(problem('error', 'BAD_DATE',
      `② transaction date must be YYYY-MM-DD (got "${invoice.date}")`));
  }

  /* ── 3. Description, and the 軽減税率 marking ────────────────────────── */

  const lines = Array.isArray(invoice.lines) ? invoice.lines : [];
  if (!lines.length) {
    problems.push(problem('error', 'NO_LINES', '③ at least one line is required'));
  }

  lines.forEach((line, i) => {
    if (!present(line.description)) {
      problems.push(problem('error', 'MISSING_DESCRIPTION', `③ line ${i + 1} has no description (取引内容)`));
    }
    if (!Number.isFinite(Number(line.quantity)) || Number(line.quantity) <= 0) {
      problems.push(problem('error', 'BAD_QUANTITY', `③ line ${i + 1} has an invalid quantity`));
    }
    if (!Number.isFinite(Number(line.unit_price))) {
      problems.push(problem('error', 'BAD_PRICE', `③ line ${i + 1} has an invalid unit price`));
    }
  });

  const reducedLines = lines.filter((l) => l.rate_category === 'reduced');
  const categories = new Set(lines.map((l) => l.rate_category ?? 'standard'));

  if (reducedLines.length) {
    // The requirement is that the document MARKS them, not that the totals
    // happen to be right. A symbol plus a legend is the usual form.
    const unmarked = reducedLines.filter((l) => !l.reduced_rate_mark);
    if (unmarked.length) {
      problems.push(problem('error', 'REDUCED_RATE_NOT_MARKED',
        `③ ${unmarked.length} reduced-rate line(s) are not marked as 軽減税率対象. ` +
        `When an invoice mixes rates the 8% items must be identified on the document ` +
        `itself (typically a ※ with a legend) — a correct subtotal does not satisfy this.`));
    }
    if (!present(invoice.reduced_rate_legend) && categories.size > 1) {
      problems.push(problem('warning', 'NO_REDUCED_RATE_LEGEND',
        '③ no legend explaining the 軽減税率 mark — a mark with nothing defining it is not much use to the recipient'));
    }
  }

  /* ── 4 & 5. Per-rate subtotals, rates, and tax amounts ──────────────── */

  const declared = Array.isArray(invoice.tax_by_rate) ? invoice.tax_by_rate : [];

  if (!declared.length) {
    problems.push(problem('error', 'NO_RATE_BREAKDOWN',
      '④⑤ per-rate subtotals and tax amounts (税率ごとに区分した対価の額・消費税額等) are required'));
  }

  for (const entry of declared) {
    const hasRate = entry.rate != null;
    const hasTax = entry.tax != null;
    // Full invoice: both. Simplified: either will do.
    if (simplified ? (!hasRate && !hasTax) : (!hasRate || !hasTax)) {
      problems.push(problem('error', 'INCOMPLETE_RATE_BREAKDOWN',
        simplified
          ? `④⑤ ${RATE_LABELS[entry.rate_category] ?? entry.rate_category}: a 簡易インボイス needs either the rate or the tax amount`
          : `④⑤ ${RATE_LABELS[entry.rate_category] ?? entry.rate_category}: a full 適格請求書 needs both the applied rate and the tax amount`));
    }
  }

  // The arithmetic, including the per-line rounding check.
  const taxCheck = verifyDeclaredTax(invoice, { rounding });
  problems.push(...taxCheck.issues.map((i) => problem(i.severity, i.code, `⑤ ${i.message}`, i)));

  const computedGross = taxCheck.computed.gross;
  if (invoice.total != null && Number(invoice.total) !== computedGross) {
    problems.push(problem('error', 'TOTAL_MISMATCH',
      `declared total ¥${invoice.total}, recalculated ¥${computedGross}`,
      { expected: computedGross, declared: Number(invoice.total) }));
  }

  /* ── 6. Recipient ───────────────────────────────────────────────────── */

  if (!simplified && !present(invoice.recipient?.name)) {
    problems.push(problem('error', 'MISSING_RECIPIENT',
      '⑥ recipient name (書類の交付を受ける事業者の氏名または名称) is required. ' +
      'Only 簡易インボイス may omit it.'));
  }

  /* ── Advisory ───────────────────────────────────────────────────────── */

  const boundary = isIsoDate(invoice.date) ? boundaryWarning(invoice.date) : null;
  if (boundary) problems.push(problem('info', 'TRANSITIONAL_BOUNDARY', boundary.message, boundary));

  const errors = problems.filter((p) => p.severity === 'error');

  return {
    ok: errors.length === 0,
    // "Qualified" is the word that matters: the recipient's credit depends on
    // it, so it is reported separately from "we found nothing wrong".
    qualified: errors.length === 0,
    simplified,
    problems,
    errors: errors.length,
    warnings: problems.filter((p) => p.severity === 'warning').length,
    registration,
    tax: taxCheck.computed,
    perLineTax: taxCheck.perLine,
    required: requiredItemStatus(problems, simplified),
  };
}

/** Per-item status, so a report can show the six requirements as a checklist. */
function requiredItemStatus(problems, simplified) {
  const codes = new Set(problems.filter((p) => p.severity === 'error').map((p) => p.code));
  const failed = (...cs) => cs.some((c) => codes.has(c));

  return [
    { item: 1, label: '発行者名・登録番号', ok: !failed('MISSING_ISSUER_NAME', 'INVALID_REGISTRATION') },
    { item: 2, label: '取引年月日', ok: !failed('MISSING_DATE', 'BAD_DATE') },
    { item: 3, label: '取引内容（軽減税率の明示）', ok: !failed('NO_LINES', 'MISSING_DESCRIPTION', 'REDUCED_RATE_NOT_MARKED', 'BAD_QUANTITY', 'BAD_PRICE') },
    { item: 4, label: '税率ごとの対価の額・適用税率', ok: !failed('NO_RATE_BREAKDOWN', 'INCOMPLETE_RATE_BREAKDOWN', 'NET_MISMATCH') },
    { item: 5, label: '税率ごとの消費税額等', ok: !failed('TAX_MISMATCH', 'TAX_ROUNDED_PER_LINE', 'TAX_RATE_NOT_DECLARED', 'TOTAL_MISMATCH') },
    { item: 6, label: simplified ? '交付先（簡易のため任意）' : '交付先の氏名または名称', ok: !failed('MISSING_RECIPIENT') },
  ];
}

/**
 * The recipient's view: what this invoice is worth as a purchase tax credit.
 *
 * The question an accounts-payable system actually asks, and the reason the
 * transitional schedule is in this library at all.
 */
export function creditFor(invoice, { rounding = 'floor' } = {}) {
  const result = validateInvoice(invoice, { rounding });
  const registered = result.registration.valid;
  const tax = result.tax.tax;

  const credit = creditableTax(tax, { date: invoice.date, registered: registered && result.qualified });

  return {
    ...credit,
    tax,
    qualified: result.qualified,
    registered,
    note: result.qualified
      ? credit.note
      : `the invoice is not a qualified 適格請求書 (${result.errors} error(s)), ` +
        `so the recipient is treated as holding no qualified invoice: ${credit.note}`,
  };
}

export { lineNet };

/**
 * 経過措置 — the transitional measure for purchases from non-registered suppliers.
 *
 * Before October 2023 the purchase tax credit (仕入税額控除) did not depend on
 * whether your supplier was registered. Under インボイス制度 it does: without a
 * qualified invoice there is, eventually, no credit at all. The transition is
 * phased, and the phase changes the number your accounting system has to post:
 *
 *   2023-10-01 … 2026-09-30   80% of the tax is creditable
 *   2026-10-01 … 2029-09-30   50%
 *   2029-10-01 onwards         0% — no credit without a qualified invoice
 *
 * The date matters more than it looks. A system that hard-codes 80% was
 * correct for three years and silently wrong from 1 October 2026 — which is
 * now. That is the sort of thing that is discovered at year end, applied to
 * twelve months of postings.
 *
 * So the schedule is data, with its own boundaries, and the rate is looked up
 * by transaction date rather than by "today".
 *
 * Nothing here is tax advice. See the README.
 */

export class TransitionalError extends Error {}

/**
 * Each entry applies from `from` up to and including `to` (null = open-ended).
 * Dates are ISO strings so a plain string comparison is a date comparison.
 */
export const SCHEDULE = [
  { from: '2023-10-01', to: '2026-09-30', creditable: 0.80, label: '経過措置 80%' },
  { from: '2026-10-01', to: '2029-09-30', creditable: 0.50, label: '経過措置 50%' },
  { from: '2029-10-01', to: null, creditable: 0, label: '控除不可 0%' },
];

/** The system began on this date; before it the question does not apply. */
export const SYSTEM_START = '2023-10-01';

const isIsoDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s ?? ''));

/**
 * The creditable proportion for a purchase on `date` from an UNREGISTERED
 * supplier. A registered supplier's qualified invoice is always 100%.
 */
export function creditableProportion(date) {
  if (!isIsoDate(date)) throw new TransitionalError(`date must be YYYY-MM-DD (got "${date}")`);

  if (date < SYSTEM_START) {
    return {
      creditable: 1,
      label: 'インボイス制度前',
      note: 'before 2023-10-01 the credit did not depend on supplier registration',
      phase: null,
    };
  }

  const phase = SCHEDULE.find((p) => date >= p.from && (p.to === null || date <= p.to));
  if (!phase) throw new TransitionalError(`no transitional phase covers ${date}`);

  return {
    creditable: phase.creditable,
    label: phase.label,
    phase,
    note: phase.creditable === 0
      ? 'no purchase tax credit without a qualified invoice'
      : `${Math.round(phase.creditable * 100)}% of the tax is creditable until ${phase.to}`,
  };
}

/**
 * The creditable tax on a purchase.
 *
 * `registered` is whether the SUPPLIER holds a registration number, which is
 * the only thing that decides whether the transitional haircut applies.
 */
export function creditableTax(taxAmount, { date, registered, rounding = Math.floor }) {
  const tax = Number(taxAmount);
  if (!Number.isFinite(tax)) throw new TransitionalError('taxAmount must be a number');

  if (registered) {
    return {
      creditable: tax, disallowed: 0, proportion: 1,
      label: '適格請求書', note: 'qualified invoice — fully creditable',
    };
  }

  const { creditable: proportion, label, note, phase } = creditableProportion(date);
  const creditable = rounding(tax * proportion);

  return {
    creditable,
    disallowed: tax - creditable,
    proportion, label, note, phase,
  };
}

/**
 * Warns when a phase boundary falls near a date — the thing nobody diarises.
 *
 * Worth surfacing because the change is silent: no error is raised on 1
 * October, the numbers simply become wrong.
 */
export function boundaryWarning(date, { windowDays = 90 } = {}) {
  if (!isIsoDate(date)) return null;
  const at = Date.parse(`${date}T00:00:00Z`);

  for (const phase of SCHEDULE) {
    const starts = Date.parse(`${phase.from}T00:00:00Z`);
    const days = Math.round((starts - at) / 86400000);
    if (days > 0 && days <= windowDays) {
      return {
        in: days, on: phase.from, becomes: phase.creditable,
        message: `the transitional rate changes to ${Math.round(phase.creditable * 100)}% ` +
          `on ${phase.from}, in ${days} day(s) — nothing will error, the figures just become wrong`,
      };
    }
    if (days <= 0 && days > -windowDays) {
      return {
        in: days, on: phase.from, becomes: phase.creditable,
        message: `the transitional rate changed to ${Math.round(phase.creditable * 100)}% ` +
          `on ${phase.from}, ${-days} day(s) ago — check that postings since then used it`,
      };
    }
  }
  return null;
}

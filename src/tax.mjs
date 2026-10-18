/**
 * 消費税 — consumption tax, and the rule that catches most systems out.
 *
 * THE RULE: under インボイス制度, tax is calculated and rounded ONCE PER RATE
 * PER INVOICE (税率ごとに1回の端数処理). Rounding each line and summing the
 * results is not permitted.
 *
 * This is the single most common defect I would expect to find in a Japanese
 * billing system, and it is invisible: both methods produce a number that
 * looks right, and they differ by a few yen. Nobody notices until a tax audit
 * or a counterparty's ledger disagrees by ¥3 — and then somebody spends a day
 * on it.
 *
 * Worked example, 10% on three lines of ¥105 each:
 *
 *   per line   : round(10.5) × 3  = 11 + 11 + 11 = ¥33   ← not permitted
 *   per rate    : round(315 × 0.10)             = ¥32   ← correct
 *
 * `compareRounding()` below exists to show the gap on real data, because the
 * argument "this is only a couple of yen" is exactly how the defect survives.
 *
 * Rates: 10% standard, 8% 軽減税率 (reduced — food and drink excluding alcohol
 * and dining out, plus qualifying newspapers). 0% / exempt exist and are
 * carried through separately.
 *
 * Rounding direction is the issuer's choice (切り捨て / 切り上げ / 四捨五入) but
 * must be applied consistently. 切り捨て (floor) is the common default.
 *
 * Nothing here is tax advice. See the README.
 */

export const RATES = {
  standard: 0.10,
  reduced: 0.08,
  exempt: 0,
};

/**
 * The same rates as integer percentages, and the reason they exist.
 *
 * Tax must be computed in exact yen, and binary floating point will not do it:
 *
 *   1100 * 0.10 / 1.10  ===  99.99999999999999   → floors to ¥99
 *   1100 * 10   / 110   ===  100                 → floors to ¥100
 *
 * ¥1,100 tax-inclusive at 10% is ¥100 of tax. The first form is off by a yen
 * on a round number, which is both wrong and the kind of wrong that looks like
 * a rounding-rule argument when it is really a representation bug.
 *
 * So every calculation multiplies by an integer FIRST and divides ONCE at the
 * end. That keeps the numerator exact for any realistic yen amount and leaves
 * a single division to round, which is what the statute describes anyway.
 */
export const RATE_PERCENT = {
  standard: 10,
  reduced: 8,
  exempt: 0,
};

export const RATE_LABELS = {
  standard: '標準税率 10%',
  reduced: '軽減税率 8%',
  exempt: '非課税・免税 0%',
};

export const ROUNDING = {
  /** 切り捨て — the usual default. */
  floor: (n) => Math.floor(n),
  /** 切り上げ */
  ceil: (n) => Math.ceil(n),
  /** 四捨五入 — half away from zero, not JS's Math.round (which is half up and
   *  therefore wrong for negative amounts on a credit note). */
  round: (n) => (n < 0 ? -Math.round(-n) : Math.round(n)),
};

export class TaxError extends Error {}

const rateOf = (line) => {
  if (line.rate_category && !(line.rate_category in RATES)) {
    throw new TaxError(`unknown rate_category "${line.rate_category}"`);
  }
  return RATES[line.rate_category ?? 'standard'];
};

/** Line amount before tax, in yen. Not rounded here — see the rule above. */
export const lineNet = (line) => Number(line.quantity) * Number(line.unit_price);

/**
 * Calculates tax the correct way: group by rate, sum the net, round once.
 *
 * `taxInclusive` handles 税込 pricing, where the line prices already contain
 * tax and the tax portion is extracted — still once per rate.
 */
export function calculateTax(lines, { rounding = 'floor', taxInclusive = false } = {}) {
  const round = ROUNDING[rounding];
  if (!round) throw new TaxError(`unknown rounding mode "${rounding}"`);

  const groups = new Map();

  for (const line of lines) {
    const rate = rateOf(line);
    const key = line.rate_category ?? 'standard';
    const amount = lineNet(line);

    if (!Number.isFinite(amount)) {
      throw new TaxError(`line "${line.description ?? '?'}" has a non-numeric amount`);
    }

    const group = groups.get(key) ?? { category: key, rate, gross: 0, net: 0, lines: 0 };
    group.lines += 1;
    if (taxInclusive) group.gross += amount;
    else group.net += amount;
    groups.set(key, group);
  }

  const byRate = [...groups.values()]
    .map((g) => {
      const percent = RATE_PERCENT[g.category];
      if (taxInclusive) {
        // 税込 → extract. Integer numerator, one division: gross × p / (100 + p).
        const tax = percent === 0 ? 0 : round((g.gross * percent) / (100 + percent));
        return { ...g, net: g.gross - tax, tax, gross: g.gross };
      }
      const tax = round((g.net * percent) / 100);
      return { ...g, tax, gross: g.net + tax };
    })
    .sort((a, b) => b.rate - a.rate);

  return {
    byRate,
    net: byRate.reduce((n, g) => n + g.net, 0),
    tax: byRate.reduce((n, g) => n + g.tax, 0),
    gross: byRate.reduce((n, g) => n + g.gross, 0),
    rounding,
    taxInclusive,
  };
}

/**
 * The same figures computed the WRONG way — rounding every line — so the
 * difference can be shown rather than asserted.
 *
 * Kept deliberately, as evidence. "A few yen" is how this defect survives
 * review; a number per invoice is how it stops.
 */
export function calculateTaxPerLine(lines, { rounding = 'floor' } = {}) {
  const round = ROUNDING[rounding];
  const groups = new Map();

  for (const line of lines) {
    const key = line.rate_category ?? 'standard';
    const rate = rateOf(line);
    // Rounded per line: not permitted. Same integer-first arithmetic, so the
    // difference shown against calculateTax is purely the rounding rule and
    // not a floating-point artefact.
    const tax = round((lineNet(line) * RATE_PERCENT[key]) / 100);
    const group = groups.get(key) ?? { category: key, rate, net: 0, tax: 0 };
    group.net += lineNet(line);
    group.tax += tax;
    groups.set(key, group);
  }

  const byRate = [...groups.values()].sort((a, b) => b.rate - a.rate);
  return {
    byRate,
    net: byRate.reduce((n, g) => n + g.net, 0),
    tax: byRate.reduce((n, g) => n + g.tax, 0),
  };
}

/** Shows the gap between the two methods, per rate and in total. */
export function compareRounding(lines, options = {}) {
  const correct = calculateTax(lines, options);
  const wrong = calculateTaxPerLine(lines, options);

  const perRate = correct.byRate.map((g) => {
    const other = wrong.byRate.find((w) => w.category === g.category);
    return {
      category: g.category,
      label: RATE_LABELS[g.category],
      perRateTax: g.tax,
      perLineTax: other?.tax ?? 0,
      difference: (other?.tax ?? 0) - g.tax,
    };
  });

  return {
    perRate,
    correctTotal: correct.tax,
    perLineTotal: wrong.tax,
    difference: wrong.tax - correct.tax,
    differs: wrong.tax !== correct.tax,
  };
}

/**
 * Checks an invoice's declared tax against a recalculation.
 *
 * Reports the per-line figure explicitly when that is what the declared total
 * matches — the most useful diagnostic this library produces, because it turns
 * "your tax is wrong by ¥1" into "you are rounding per line".
 */
export function verifyDeclaredTax(invoice, { rounding = 'floor' } = {}) {
  const computed = calculateTax(invoice.lines ?? [], {
    rounding, taxInclusive: Boolean(invoice.tax_inclusive),
  });
  const perLine = calculateTaxPerLine(invoice.lines ?? [], { rounding });

  const issues = [];

  for (const group of computed.byRate) {
    const declared = (invoice.tax_by_rate ?? []).find((d) => d.rate_category === group.category);
    if (!declared) {
      issues.push({
        severity: 'error',
        code: 'TAX_RATE_NOT_DECLARED',
        message: `no declared tax total for ${RATE_LABELS[group.category]} — ` +
          `インボイス requires a subtotal and a tax amount for every rate present`,
      });
      continue;
    }
    if (Number(declared.tax) !== group.tax) {
      const matchesPerLine = Number(declared.tax) ===
        (perLine.byRate.find((p) => p.category === group.category)?.tax ?? null);
      issues.push({
        severity: 'error',
        code: matchesPerLine ? 'TAX_ROUNDED_PER_LINE' : 'TAX_MISMATCH',
        message: matchesPerLine
          ? `${RATE_LABELS[group.category]}: declared ¥${declared.tax} matches per-LINE rounding. ` +
            `Tax must be rounded once per rate per invoice (税率ごとに1回の端数処理) — ` +
            `the correct figure is ¥${group.tax}.`
          : `${RATE_LABELS[group.category]}: declared ¥${declared.tax}, recalculated ¥${group.tax}`,
        expected: group.tax,
        declared: Number(declared.tax),
      });
    }
    if (declared.net != null && Number(declared.net) !== group.net) {
      issues.push({
        severity: 'error',
        code: 'NET_MISMATCH',
        message: `${RATE_LABELS[group.category]}: declared net ¥${declared.net}, recalculated ¥${group.net}`,
      });
    }
  }

  // A declared rate that does not occur on any line is a different defect and
  // worth its own message.
  for (const declared of invoice.tax_by_rate ?? []) {
    if (!computed.byRate.some((g) => g.category === declared.rate_category)) {
      issues.push({
        severity: 'warning',
        code: 'TAX_RATE_NOT_USED',
        message: `declared a total for ${RATE_LABELS[declared.rate_category] ?? declared.rate_category}, ` +
          `but no line uses that rate`,
      });
    }
  }

  return { computed, perLine, issues, ok: !issues.some((i) => i.severity === 'error') };
}

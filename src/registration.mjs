/**
 * 登録番号 — the qualified-invoice issuer registration number.
 *
 * Format: "T" followed by 13 digits.
 *
 * For a corporation those 13 digits are its 法人番号 (corporate number), which
 * carries a check digit — so a typo is detectable locally, without calling the
 * National Tax Agency's lookup. That is worth implementing properly: it turns
 * "this number might be wrong, we will find out at filing" into an error at
 * data entry, which is where it is cheap to fix.
 *
 * The check digit is the FIRST of the 13 digits, computed from the remaining
 * twelve (法人番号法 / 国税庁 specification):
 *
 *     check = 9 − ( Σ(n=1..12) Pn × Qn ) mod 9
 *
 *     Pn = the n-th digit counting from the RIGHT of the 12-digit base
 *     Qn = 1 when n is odd, 2 when n is even
 *
 * Verified against the National Tax Agency's own number, T7000012050002.
 *
 * A sole proprietor (個人事業主) is issued a 13-digit number that is NOT a
 * 法人番号 and does not satisfy that formula. So a failed check digit is
 * reported as a warning with that explanation, not as a hard rejection —
 * rejecting it outright would lock out every sole trader, which is exactly
 * the kind of overconfident validation that makes compliance software hated.
 *
 * Nothing here is tax advice. See the README.
 */

export const REGISTRATION_PATTERN = /^T\d{13}$/;

export class RegistrationError extends Error {}

/** Normalises what a human or an OCR pass actually types. */
export function normalise(input) {
  return String(input ?? '')
    .trim()
    // Full-width characters are what you get from a Japanese keyboard, a PDF,
    // or a copy-paste out of Excel. Rejecting them would be technically
    // correct and practically useless.
    .replace(/[Ａ-Ｚａ-ｚ０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[\s　\-‐-―−ー]/g, '')
    .toUpperCase();
}

/**
 * The 法人番号 check digit for a 12-digit base.
 * @param {string} base exactly 12 digits
 */
export function checkDigit(base) {
  if (!/^\d{12}$/.test(base)) throw new RegistrationError('base must be exactly 12 digits');

  let sum = 0;
  for (let n = 1; n <= 12; n++) {
    const digit = Number(base[12 - n]); // n counted from the right
    sum += digit * (n % 2 === 1 ? 1 : 2);
  }
  return 9 - (sum % 9);
}

/** Builds a valid corporate registration number from a 12-digit base. */
export function fromBase(base) {
  return `T${checkDigit(base)}${base}`;
}

/**
 * Validates a registration number.
 *
 * Returns `{ valid, normalised, kind, warnings, errors }` rather than a
 * boolean, because the caller needs to tell the three cases apart: malformed
 * (reject), corporate with a bad check digit (almost certainly a typo), and
 * plausible-but-unverifiable (a sole trader, accept with a note).
 */
export function validateRegistration(input) {
  const normalised = normalise(input);
  const errors = [];
  const warnings = [];

  if (!normalised) {
    return { valid: false, normalised, kind: 'missing', errors: ['登録番号 is missing'], warnings };
  }

  if (!REGISTRATION_PATTERN.test(normalised)) {
    // Say what is wrong, specifically. "Invalid format" sends somebody to the
    // manual; naming the defect lets them fix it.
    if (!normalised.startsWith('T')) {
      errors.push(`登録番号 must begin with "T" (got "${normalised.slice(0, 1)}")`);
    }
    const digits = normalised.replace(/^T/, '');
    if (!/^\d*$/.test(digits)) {
      errors.push('登録番号 must be "T" followed by digits only');
    } else if (digits.length !== 13) {
      errors.push(`登録番号 must have 13 digits after the T (got ${digits.length})`);
    }
    return { valid: false, normalised, kind: 'malformed', errors, warnings };
  }

  const digits = normalised.slice(1);
  const declared = Number(digits[0]);
  const base = digits.slice(1);
  const expected = checkDigit(base);

  if (declared === expected) {
    return { valid: true, normalised, kind: 'corporate', errors, warnings, checkDigit: expected };
  }

  // Format is right, check digit is not. Either a typo in a corporate number
  // or a sole proprietor's number, and we cannot tell which from the number
  // alone — so say exactly that.
  warnings.push(
    `check digit does not match the 法人番号 rule (expected ${expected}, got ${declared}). ` +
    `This is a typo if the counterparty is a corporation; it is normal if they are a ` +
    `sole proprietor (個人事業主), whose number is not a 法人番号. ` +
    `Confirm against the National Tax Agency's published register.`,
  );

  return {
    valid: true, normalised, kind: 'unverified',
    errors, warnings, checkDigit: expected, declaredCheckDigit: declared,
  };
}

/** The NTA's public lookup URL for a number — the only authoritative check. */
export const registerLookupUrl = (registration) => {
  const normalised = normalise(registration);
  return `https://www.invoice-kohyo.nta.go.jp/regno-search/detail?selRegNo=${normalised.replace(/^T/, '')}`;
};

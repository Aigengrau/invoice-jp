/**
 * 電子帳簿保存法 — the Electronic Books Preservation Act, 電子取引 rules.
 *
 * Since January 2024 an invoice received electronically must be KEPT
 * electronically. Printing the PDF and filing the paper is no longer
 * compliant, which is how most small businesses were doing it, and the
 * obligation applies regardless of company size.
 *
 * Two requirements, and a system satisfies both or neither:
 *
 * 真実性の確保 — integrity. Satisfied by ANY ONE of:
 *     a. a timestamp applied at issue
 *     b. a timestamp applied on receipt
 *     c. a system that records or prevents amendment and deletion
 *     d. documented internal procedures (事務処理規程) preventing alteration
 *
 *   (d) is the one small businesses actually use, because it is a document
 *   rather than a purchase — and it is the one systems forget to record, so
 *   it is checkable here.
 *
 * 可視性の確保 — visibility. Requires ALL of:
 *     a. display and print on demand
 *     b. system documentation (システム概要書)
 *     c. search by 取引年月日, 取引金額 and 取引先 — those three specifically,
 *        with range search on date and amount, and combinations of two or
 *        more. A business under ¥50M in sales may be relieved of the range
 *        and combination parts if it can supply the data on demand.
 *
 * The search requirement is the interesting one to validate: a store that
 * cannot search by counterparty is non-compliant however well it archives, and
 * "we have the files in a folder" fails on exactly this point.
 *
 * Nothing here is tax advice. See the README.
 */

export const INTEGRITY_METHODS = {
  timestamp_at_issue: 'タイムスタンプ（発行時）',
  timestamp_on_receipt: 'タイムスタンプ（受領時）',
  immutable_system: '訂正削除の履歴が残る／できないシステム',
  written_procedures: '事務処理規程',
};

export const SEARCH_FIELDS = {
  date: '取引年月日',
  amount: '取引金額',
  counterparty: '取引先',
};

/** Relief threshold for the range/combination search requirements, in yen. */
export const SMALL_BUSINESS_SALES_LIMIT = 50_000_000;

const problem = (severity, code, message) => ({ severity, code, message });

/**
 * Checks a storage arrangement.
 *
 * `capabilities` describes the system; `record` is one stored document.
 * Separating them matters: most failures are properties of the SYSTEM, not of
 * any individual record, and a per-record check cannot see them.
 */
export function checkStorage({ capabilities = {}, record = null, annualSales = null } = {}) {
  const problems = [];

  /* ── 真実性の確保 ─────────────────────────────────────────────────────── */

  const methods = Object.keys(INTEGRITY_METHODS).filter((m) => capabilities[m]);

  if (!methods.length) {
    problems.push(problem('error', 'NO_INTEGRITY_MEASURE',
      '真実性の確保: none of the four permitted measures is in place. ' +
      'The cheapest is 事務処理規程 — documented procedures preventing alteration — ' +
      'which is a written policy rather than a purchase.'));
  }

  if (methods.length === 1 && methods[0] === 'written_procedures' && !capabilities.procedures_document) {
    // Claiming the procedure route without the document is the common gap:
    // the policy is "understood" rather than written, and that does not count.
    problems.push(problem('error', 'PROCEDURES_NOT_DOCUMENTED',
      '真実性の確保: relying on 事務処理規程, but no procedures document is recorded. ' +
      'The regulation requires it to exist in writing and be available.'));
  }

  /* ── 可視性の確保 ─────────────────────────────────────────────────────── */

  if (!capabilities.display_and_print) {
    problems.push(problem('error', 'NO_DISPLAY_OR_PRINT',
      '可視性の確保: records must be displayable and printable on demand'));
  }

  if (!capabilities.system_documentation) {
    problems.push(problem('warning', 'NO_SYSTEM_DOCUMENTATION',
      '可視性の確保: no システム概要書 recorded. Required where the system is not ' +
      'off-the-shelf; a short description of how records are stored and retrieved.'));
  }

  const searchable = capabilities.searchable_fields ?? [];
  const missing = Object.keys(SEARCH_FIELDS).filter((f) => !searchable.includes(f));
  if (missing.length) {
    problems.push(problem('error', 'SEARCH_FIELDS_MISSING',
      `可視性の確保: cannot search by ${missing.map((m) => SEARCH_FIELDS[m]).join('、')}. ` +
      `All three of ${Object.values(SEARCH_FIELDS).join('、')} are required — ` +
      `a folder of files fails on exactly this point.`));
  }

  const smallBusiness = annualSales != null && annualSales <= SMALL_BUSINESS_SALES_LIMIT;

  if (!smallBusiness) {
    if (!capabilities.range_search) {
      problems.push(problem('error', 'NO_RANGE_SEARCH',
        '可視性の確保: range search on 取引年月日 and 取引金額 is required ' +
        `(relief applies only below ¥${SMALL_BUSINESS_SALES_LIMIT.toLocaleString()} in sales)`));
    }
    if (!capabilities.combined_search) {
      problems.push(problem('error', 'NO_COMBINED_SEARCH',
        '可視性の確保: searching on two or more conditions together is required'));
    }
  } else if (!capabilities.range_search || !capabilities.combined_search) {
    problems.push(problem('info', 'SMALL_BUSINESS_RELIEF',
      `below ¥${SMALL_BUSINESS_SALES_LIMIT.toLocaleString()} in sales, so range and combined ` +
      'search are not required — provided the data can be supplied on demand in a usable form'));
  }

  /* ── The record itself ───────────────────────────────────────────────── */

  if (record) {
    for (const [field, label] of Object.entries(SEARCH_FIELDS)) {
      // A searchable system still fails if the metadata was never captured.
      if (record[field] == null || String(record[field]).trim() === '') {
        problems.push(problem('error', 'RECORD_METADATA_MISSING',
          `the stored record has no ${label} — the search requirement cannot be met ` +
          `for a document whose metadata was never captured`));
      }
    }
    if (methods.includes('timestamp_at_issue') || methods.includes('timestamp_on_receipt')) {
      if (!record.timestamp) {
        problems.push(problem('error', 'TIMESTAMP_MISSING',
          'integrity relies on a timestamp, but this record carries none'));
      }
    }
    if (record.amended && !record.amendment_log) {
      problems.push(problem('error', 'AMENDMENT_NOT_LOGGED',
        'the record was amended with no amendment history — ' +
        'integrity requires that corrections and deletions leave a trace'));
    }
  }

  const errors = problems.filter((p) => p.severity === 'error');

  return {
    ok: errors.length === 0,
    compliant: errors.length === 0,
    integrityMethods: methods.map((m) => INTEGRITY_METHODS[m]),
    smallBusinessRelief: smallBusiness,
    problems,
    errors: errors.length,
    warnings: problems.filter((p) => p.severity === 'warning').length,
  };
}

/**
 * The minimum arrangement that passes, for reference.
 *
 * Useful as a target: it is also the cheapest compliant setup, since
 * 事務処理規程 is a document and the search requirement is three indexed
 * columns.
 */
export const MINIMUM_COMPLIANT = {
  written_procedures: true,
  procedures_document: 'docs/事務処理規程.pdf',
  display_and_print: true,
  system_documentation: 'docs/システム概要書.md',
  searchable_fields: ['date', 'amount', 'counterparty'],
  range_search: true,
  combined_search: true,
};

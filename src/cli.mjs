#!/usr/bin/env node
/**
 * The CLI.
 *
 *   node src/cli.mjs check fixtures/valid.json
 *   node src/cli.mjs check fixtures/*.json
 *   node src/cli.mjs rounding fixtures/valid.json     show the per-rate vs per-line gap
 *   node src/cli.mjs credit fixtures/valid.json       the recipient's purchase tax credit
 *   node src/cli.mjs regno T7000012050002             validate a registration number
 *   node src/cli.mjs storage                          電子帳簿保存法 self-check
 */

import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { validateInvoice, creditFor } from './validate.mjs';
import { validateRegistration, registerLookupUrl, fromBase } from './registration.mjs';
import { compareRounding, RATE_LABELS } from './tax.mjs';
import { checkStorage, MINIMUM_COMPLIANT } from './denshocho.mjs';
import { creditableProportion, SCHEDULE } from './transitional.mjs';

const C = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  ok: (s) => `\x1b[32m${s}\x1b[0m`,
  warn: (s) => `\x1b[33m${s}\x1b[0m`,
  bad: (s) => `\x1b[31m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
};

const yen = (n) => `¥${Number(n ?? 0).toLocaleString('ja-JP')}`;
const MARK = { error: C.bad('✗'), warning: C.warn('!'), info: C.dim('i') };

async function load(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

async function main() {
  const [command, ...args] = process.argv.slice(2);

  switch (command) {
    case 'check': return check(args);
    case 'rounding': return rounding(args);
    case 'credit': return credit(args);
    case 'regno': return regno(args);
    case 'storage': return storage();
    case 'schedule': return schedule();
    default:
      console.error('Usage: check <files> | rounding <file> | credit <file> | regno <number> | storage | schedule');
      process.exit(2);
  }
}

/* ── check ──────────────────────────────────────────────────────────────── */

async function check(paths) {
  if (!paths.length) { console.error('Usage: check <invoice.json> …'); process.exit(2); }

  let failed = 0;

  for (const path of paths) {
    const invoice = await load(path);
    const result = validateInvoice(invoice);

    const verdict = result.qualified
      ? C.ok(result.simplified ? '適格簡易請求書' : '適格請求書')
      : C.bad('NOT a qualified invoice');

    console.log(`\n${C.bold(basename(path))}  ${verdict}`);
    if (invoice._note) console.log(`  ${C.dim(invoice._note)}`);

    // The six statutory items as a checklist. This is the shape the person
    // fixing a template needs; a list of error codes is not.
    console.log();
    for (const item of result.required) {
      console.log(`  ${item.ok ? C.ok('✓') : C.bad('✗')} ${String(item.item)}  ${item.label}`);
    }

    if (result.problems.length) {
      console.log();
      for (const p of result.problems) {
        console.log(`  ${MARK[p.severity]} ${C.dim(p.code)}`);
        for (const line of wrap(p.message, 76)) console.log(`      ${line}`);
      }
    }

    console.log();
    for (const group of result.tax.byRate) {
      console.log(`  ${RATE_LABELS[group.category].padEnd(18)} net ${yen(group.net).padStart(11)}` +
        `   tax ${yen(group.tax).padStart(9)}`);
    }
    console.log(`  ${'合計'.padEnd(18)} net ${yen(result.tax.net).padStart(11)}` +
      `   tax ${yen(result.tax.tax).padStart(9)}   total ${yen(result.tax.gross)}`);

    if (!result.qualified) failed++;
  }

  console.log(`\n${failed ? C.bad(`${failed} of ${paths.length} not qualified`) : C.ok(`all ${paths.length} qualified`)}\n`);
  process.exit(failed ? 1 : 0);
}

/* ── rounding ───────────────────────────────────────────────────────────── */

async function rounding([path]) {
  if (!path) { console.error('Usage: rounding <invoice.json>'); process.exit(2); }
  const invoice = await load(path);
  const cmp = compareRounding(invoice.lines ?? [], { taxInclusive: Boolean(invoice.tax_inclusive) });

  console.log(C.bold('\n端数処理 — once per rate, or once per line\n'));
  console.log(`  ${'rate'.padEnd(20)} ${'per rate'.padStart(10)} ${'per line'.padStart(10)} ${'diff'.padStart(8)}`);
  console.log(`  ${C.dim('─'.repeat(52))}`);

  for (const row of cmp.perRate) {
    const diff = row.difference;
    const shown = diff === 0 ? C.dim('—') : (diff > 0 ? C.bad(`+${diff}`) : C.bad(String(diff)));
    console.log(`  ${row.label.padEnd(20)} ${yen(row.perRateTax).padStart(10)} ` +
      `${yen(row.perLineTax).padStart(10)} ${shown.padStart(8)}`);
  }

  console.log(`  ${C.dim('─'.repeat(52))}`);
  console.log(`  ${'total'.padEnd(20)} ${yen(cmp.correctTotal).padStart(10)} ${yen(cmp.perLineTotal).padStart(10)}` +
    ` ${(cmp.difference ? C.bad(`${cmp.difference > 0 ? '+' : ''}${cmp.difference}`) : C.dim('—')).padStart(8)}`);

  console.log(cmp.differs
    ? `\n  ${C.bad('These differ.')} Only the per-rate figure is permitted — tax is rounded\n` +
      `  once per rate per invoice (税率ごとに1回の端数処理). The per-line result\n` +
      `  looks right on the page and is wrong.\n`
    : `\n  ${C.dim('No difference on this invoice — but the method still has to be per rate.')}\n`);
}

/* ── credit ─────────────────────────────────────────────────────────────── */

async function credit([path]) {
  if (!path) { console.error('Usage: credit <invoice.json>'); process.exit(2); }
  const invoice = await load(path);
  const result = creditFor(invoice);

  console.log(C.bold('\n仕入税額控除 — what this invoice is worth to the recipient\n'));
  console.log(`  qualified invoice   ${result.qualified ? C.ok('yes') : C.bad('no')}`);
  console.log(`  issuer registered   ${result.registered ? C.ok('yes') : C.bad('no')}`);
  console.log(`  consumption tax     ${yen(result.tax)}`);
  console.log(`  creditable          ${C.bold(yen(result.creditable))} ${C.dim(`(${Math.round(result.proportion * 100)}% · ${result.label})`)}`);
  if (result.disallowed) console.log(`  not creditable      ${C.bad(yen(result.disallowed))}`);
  console.log();
  for (const line of wrap(result.note, 76)) console.log(`  ${C.dim(line)}`);
  console.log();
}

/* ── regno ──────────────────────────────────────────────────────────────── */

function regno([input]) {
  if (!input) { console.error('Usage: regno T0000000000000'); process.exit(2); }
  const r = validateRegistration(input);

  console.log(C.bold('\n登録番号\n'));
  console.log(`  input        ${input}`);
  console.log(`  normalised   ${r.normalised || C.dim('(empty)')}`);
  console.log(`  format       ${r.kind === 'malformed' || r.kind === 'missing' ? C.bad(r.kind) : C.ok('ok')}`);
  console.log(`  kind         ${r.kind}`);

  if (r.kind === 'corporate') {
    console.log(`  check digit  ${C.ok(`${r.checkDigit} — matches the 法人番号 rule`)}`);
  } else if (r.kind === 'unverified') {
    console.log(`  check digit  ${C.warn(`expected ${r.checkDigit}, got ${r.declaredCheckDigit}`)}`);
  }

  for (const e of r.errors) console.log(`  ${C.bad('✗')} ${e}`);
  for (const w of r.warnings) {
    console.log();
    for (const line of wrap(w, 76)) console.log(`  ${C.warn(line)}`);
  }

  if (r.normalised && r.kind !== 'malformed' && r.kind !== 'missing') {
    console.log(`\n  ${C.dim('authoritative check:')}\n  ${C.dim(registerLookupUrl(r.normalised))}`);
  }
  console.log();
  process.exit(r.valid ? 0 : 1);
}

/* ── storage ────────────────────────────────────────────────────────────── */

function storage() {
  console.log(C.bold('\n電子帳簿保存法 — 電子取引 self-check\n'));

  const cases = [
    ['a folder of PDFs on a shared drive', {
      display_and_print: true, searchable_fields: [],
    }, null],
    ['the minimum compliant arrangement', MINIMUM_COMPLIANT, null],
    ['small business, no range search', {
      ...MINIMUM_COMPLIANT, range_search: false, combined_search: false,
    }, 30_000_000],
  ];

  for (const [label, capabilities, annualSales] of cases) {
    const r = checkStorage({ capabilities, annualSales });
    console.log(`  ${r.compliant ? C.ok('✓') : C.bad('✗')} ${C.bold(label)}`);
    if (r.integrityMethods.length) console.log(`      ${C.dim(`真実性: ${r.integrityMethods.join('、')}`)}`);
    for (const p of r.problems) {
      console.log(`      ${MARK[p.severity]} ${p.message.split('.')[0]}.`);
    }
    console.log();
  }
}

function schedule() {
  console.log(C.bold('\n経過措置 — purchase tax credit from an unregistered supplier\n'));
  for (const phase of SCHEDULE) {
    console.log(`  ${phase.from} … ${(phase.to ?? 'onwards').padEnd(12)} ` +
      `${String(Math.round(phase.creditable * 100)).padStart(3)}%   ${C.dim(phase.label)}`);
  }
  const today = new Date().toISOString().slice(0, 10);
  const now = creditableProportion(today);
  console.log(`\n  today (${today}): ${C.bold(`${Math.round(now.creditable * 100)}%`)} — ${now.label}`);
  console.log(`  ${C.dim(now.note)}\n`);
}

/* ── util ───────────────────────────────────────────────────────────────── */

function wrap(text, width) {
  const words = String(text ?? '').split(/\s+/);
  const lines = [];
  let line = '';
  for (const word of words) {
    if ((line + word).length > width && line) { lines.push(line.trimEnd()); line = ''; }
    line += `${word} `;
  }
  if (line.trim()) lines.push(line.trimEnd());
  return lines;
}

export { fromBase };

main().catch((err) => {
  console.error(`\n${C.bad('error')} ${err.message}\n`);
  process.exit(1);
});

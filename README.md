# invoice-jp

Validates Japanese qualified invoices (適格請求書) against the rules that
actually catch systems out.

```
$ node src/cli.mjs check fixtures/rounded-per-line.json

rounded-per-line.json  NOT a qualified invoice

  ✓ 1  発行者名・登録番号
  ✓ 2  取引年月日
  ✓ 3  取引内容（軽減税率の明示）
  ✓ 4  税率ごとの対価の額・適用税率
  ✗ 5  税率ごとの消費税額等
  ✓ 6  交付先の氏名または名称

  ✗ TAX_ROUNDED_PER_LINE
      標準税率 10%: declared ¥1791 matches per-LINE rounding. Tax must be rounded
      once per rate per invoice (税率ごとに1回の端数処理) — the correct figure is ¥1798.
```

```bash
node src/cli.mjs check fixtures/*.json     # 3 of 6 fixtures are deliberately broken
node scripts/test.mjs                      # 57 tests
```

Zero dependencies. Nothing here is tax advice — see the bottom.

---

## Why these rules and not others

Three of Japan's invoice requirements are **invisible when you get them
wrong**. The invoice looks correct, the totals are internally consistent, and
the defect surfaces months later at an audit or in a counterparty's ledger.
Those are the three this library is built around.

### 1. Tax is rounded once per rate, not once per line

The rule (税率ごとに1回の端数処理): consumption tax is calculated and rounded
**once per tax rate per invoice**. Rounding each line and adding up the results
is not permitted.

```
10% on three lines of ¥105:
  per line   round(10.5) × 3  = 11 + 11 + 11  = ¥33    ← not permitted
  per rate   round(315 × 0.10)                = ¥32    ← correct
```

I would expect this to be the single most common defect in Japanese billing
software, because both numbers look right and they differ by a few yen. So the
library shows the gap rather than asserting it:

```
$ node src/cli.mjs rounding fixtures/rounded-per-line.json

  rate                   per rate   per line     diff
  標準税率 10%                 ¥1,798     ¥1,791       -7
```

And when a declared total matches the per-line figure, it says **which mistake
you made** — not "your tax is wrong by ¥7" but "you are rounding per line, and
the correct figure is ¥1,798". That diagnosis is the difference between a
five-minute fix and an afternoon.

### 2. Reduced-rate lines must be marked on the document

Requirement ③ includes a parenthetical that gets dropped: when an invoice mixes
8% and 10%, the 軽減税率 items must be **identified on the invoice itself** —
conventionally a ※ with a legend.

Correct subtotals do not satisfy it. `unmarked-reduced.json` has perfect
arithmetic, passes any internal review, and is not a qualified invoice. The
cost lands on your **customer**, who loses their purchase tax credit over a
missing symbol, and who will notice.

### 3. The transitional rate changed on 1 October 2026

Purchases from an **unregistered** supplier are only partly creditable, on a
schedule:

| | creditable |
|---|---|
| 2023-10-01 … 2026-09-30 | 80% |
| **2026-10-01 … 2029-09-30** | **50%** |
| 2029-10-01 onwards | 0% |

A system that hard-coded 80% was correct for three years and has been silently
wrong since October. Nothing errors on the day; the figures simply change
meaning. So the schedule is **data**, the rate is looked up by transaction
date rather than by "today", and dates near a boundary get a warning:

```
i TRANSITIONAL_BOUNDARY
    the transitional rate changed to 50% on 2026-10-01, 17 day(s) ago —
    check that postings since then used it
```

## 登録番号 check digits, verified locally

The registration number is `T` + 13 digits. For a corporation those digits are
its 法人番号, which carries a check digit — so a transposed digit is detectable
**without calling the National Tax Agency's register**:

```
check = 9 − ( Σ(n=1..12) Pn × Qn ) mod 9
        Pn = n-th digit from the right of the 12-digit base
        Qn = 1 if n odd, 2 if n even
```

Implemented and verified against the NTA's own number, `T7000012050002`. That
turns "this might be wrong, we'll find out at filing" into an error at data
entry.

**But a failed check digit is a warning, not a rejection.** A sole proprietor
(個人事業主) is issued a 13-digit number that is *not* a 法人番号 and does not
satisfy the formula. Hard-failing it would lock out every sole trader — the
kind of overconfident validation that makes compliance software hated. So the
message says exactly what is and is not known:

> check digit does not match the 法人番号 rule (expected 5, got 7). This is a
> typo if the counterparty is a corporation; it is normal if they are a sole
> proprietor. Confirm against the National Tax Agency's published register.

Full-width input is normalised, because `Ｔ７００００１２０５０００２` is what a
Japanese keyboard, a PDF and a copy-paste out of Excel actually produce.

## Yen must be exact, so the arithmetic is integer-first

This cost me a failing test and is worth stating plainly:

```js
1100 * 0.10 / 1.10   // 99.99999999999999  → floors to ¥99
1100 * 10   / 110    // 100                → floors to ¥100
```

¥1,100 tax-inclusive at 10% is ¥100 of tax. The first form is off by a yen on a
round number — wrong, and wrong in a way that looks like a rounding-rule
argument when it is really a representation bug. Every calculation here
multiplies by an integer percentage first and divides exactly once, which keeps
the numerator exact and leaves a single rounding step, as the statute describes
anyway.

`四捨五入` is also implemented half-away-from-zero rather than via `Math.round`,
which rounds `-10.5` to `-10` and is therefore wrong on a credit note.

## The six required items, as a checklist

消費税法 57条の4第1項. An invoice missing any one is not a qualified invoice.

| | item | what gets missed |
|---|---|---|
| ① | 発行者名・登録番号 | full-width digits; unverified check digit |
| ② | 取引年月日 | `2026/10/18` instead of an ISO date |
| ③ | 取引内容（軽減税率の明示） | **the 軽減税率 marking** |
| ④ | 税率ごとの対価の額・適用税率 | the rate itself, when only the tax is shown |
| ⑤ | 税率ごとの消費税額等 | **per-line rounding** |
| ⑥ | 交付先の氏名または名称 | omitted outside the simplified form |

Every problem is reported at once, not one per round trip — somebody fixing an
invoice template wants the whole list.

**適格簡易請求書** (retail, restaurant, taxi, parking, photography, travel,
repair) is supported properly: the recipient may be omitted and either the rate
or the tax amount suffices. A wholesaler claiming it is refused.

## 電子帳簿保存法

Since January 2024 an electronically received invoice must be **kept**
electronically, whatever the company's size. Printing the PDF and filing the
paper is no longer compliant, which is how most small businesses were doing it.

```
$ node src/cli.mjs storage

  ✗ a folder of PDFs on a shared drive
      ✗ 真実性の確保: none of the four permitted measures is in place.
      ✗ 可視性の確保: cannot search by 取引年月日、取引金額、取引先.
  ✓ the minimum compliant arrangement
  ✓ small business, no range search
      i below ¥50,000,000 in sales, so range and combined search are not required.
```

The checker separates the **system** from the **record**, because most failures
are properties of the system and a per-record check cannot see them — while a
perfectly searchable system still fails for a document whose counterparty was
never captured.

Two details worth knowing: 事務処理規程 (documented procedures) is the cheapest
of the four integrity routes because it is a policy rather than a purchase —
and it is the one systems claim without recording the document, so that is
checked. And a business under ¥50M in sales is relieved of the range and
combination search requirements, which is reported as information rather than
silently assumed.

## Commands

```bash
node src/cli.mjs check fixtures/*.json   # the six items, as a checklist
node src/cli.mjs rounding <invoice>      # per-rate vs per-line, in yen
node src/cli.mjs credit <invoice>        # what it is worth to the recipient
node src/cli.mjs regno T7000012050002    # check digit + the NTA lookup URL
node src/cli.mjs storage                 # 電子帳簿保存法 self-check
node src/cli.mjs schedule                # the transitional schedule, and today's rate
```

## Layout

```
src/
  registration.mjs   T+13 format, 法人番号 check digit, full-width normalisation
  tax.mjs            per-rate rounding, 税込 extraction, the per-line comparison
  validate.mjs       the six required items; 簡易インボイス
  transitional.mjs   the 80/50/0 schedule as data, with boundary warnings
  denshocho.mjs      電子帳簿保存法 integrity and search requirements
  cli.mjs
fixtures/            6 invoices — 3 correct, 3 broken in specific ways
scripts/test.mjs     57 tests
```

Each fixture carries a `_note` saying what it demonstrates, and a test asserts
the set contains both passing and failing examples — a fixture set where
everything passes demonstrates nothing.

## What this is not

**Not tax advice, and not a substitute for a 税理士.** It implements my reading
of the published rules as a set of checks, and the authoritative source is the
National Tax Agency. Before relying on any figure here, confirm it with a
qualified accountant.

Not complete, either. No 消費税申告 calculation, no 2割特例, no 簡易課税制度,
no PDF or XML parsing (invoices come in as JSON — extraction is a separate
problem), no 電子インボイス / Peppol JP PINT, and no call to the NTA register.
The check digit narrows a lookup; it does not replace one.

MIT licensed. All data is invented, including the company names.

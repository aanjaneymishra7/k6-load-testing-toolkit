import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compare, toMarkdown } from "../tools/compare.mjs";

const run = (endpoints, extra = {}) => ({ passed: true, failedRate: 0, endpoints, ...extra });
const BASE = run({ get_event: { p95: 12, p99: 20 }, create_booking: { p95: 40, p99: 60 }, login: { p95: 3, p99: 4 } });

test("slower beyond tolerance and the minimum is a regression", () => {
  const r = compare(BASE, run({ get_event: { p95: 13, p99: 21 }, create_booking: { p95: 1265, p99: 1377 }, login: { p95: 3, p99: 4 } }));
  assert.deepEqual(r.regressions, ["create_booking p95 40 ms -> 1265 ms (+3063%)", "create_booking p99 60 ms -> 1377 ms (+2195%)"]);
  assert.deepEqual(r.rows.map((x) => x.status), ["regressed", "ok", "ok"]);
});

test("small absolute changes are noise even when the percentage is large", () => {
  const r = compare(BASE, run({ ...BASE.endpoints, login: { p95: 9, p99: 12 } }));
  assert.deepEqual(r.regressions, [], "3 ms -> 9 ms is +200% but only 6 ms");
  assert.equal(compare(BASE, run({ ...BASE.endpoints, login: { p95: 9, p99: 12 } }), { minMs: 5 }).regressions.length, 2);
});

test("tolerance boundary, improvements, new and missing endpoints", () => {
  assert.equal(compare(BASE, run({ ...BASE.endpoints, create_booking: { p95: 48, p99: 72 } }), { minMs: 0 }).regressions.length, 0, "exactly +20% is allowed");
  assert.equal(compare(BASE, run({ ...BASE.endpoints, create_booking: { p95: 48.1, p99: 60 } }), { minMs: 0 }).regressions.length, 1);
  const r = compare(BASE, run({ get_event: { p95: 12, p99: 20 }, create_booking: { p95: 10, p99: 15 }, search_events: { p95: 5 } }));
  assert.deepEqual(Object.fromEntries(r.rows.map((x) => [x.name, x.status])),
    { create_booking: "improved", get_event: "ok", login: "missing in current run", search_events: "new endpoint" });
});

test("error rate and threshold verdict regressions", () => {
  assert.deepEqual(compare(BASE, run(BASE.endpoints, { failedRate: 0.02 })).regressions, ["error rate 0.00% -> 2.00%"]);
  assert.deepEqual(compare(BASE, run(BASE.endpoints, { failedRate: 0.004 })).regressions, []);
  assert.deepEqual(compare(BASE, run(BASE.endpoints, { passed: false })).regressions, ["thresholds passed in the baseline but failed now"]);
});

test("markdown and CLI exit codes", () => {
  const md = toMarkdown(compare(BASE, run({ ...BASE.endpoints, create_booking: { p95: 900, p99: 950 } })));
  assert.match(md, /\*\*2 regressions\*\*/);
  assert.match(md, /\| create_booking \| 40 ms \| 900 ms \| 60 ms \| 950 ms \| \*\*slower\*\* \|/);
  const dir = mkdtempSync(join(tmpdir(), "cmp-"));
  const [b, same, slow] = ["b", "same", "slow"].map((n) => join(dir, `${n}.json`));
  writeFileSync(b, JSON.stringify(BASE));
  writeFileSync(same, JSON.stringify(BASE));
  writeFileSync(slow, JSON.stringify(run({ ...BASE.endpoints, get_event: { p95: 400, p99: 500 } })));
  const cli = (...a) => spawnSync(process.execPath, ["tools/compare.mjs", ...a], { encoding: "utf8" });
  assert.equal(cli(b, same).status, 0);
  const out = join(dir, "diff.md");
  assert.equal(cli(b, slow, "--md", out).status, 1);
  assert.match(readFileSync(out, "utf8"), /get_event p95 12 ms -> 400 ms/);
  assert.equal(cli(b).status, 2);
  assert.equal(cli(b, join(dir, "missing.json")).status, 2);
  assert.equal(cli(b, same, "--tolerance", "abc").status, 2);
});

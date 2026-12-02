#!/usr/bin/env node
// Compare a k6 run against a baseline run and flag performance regressions.
//   node tools/compare.mjs reports/baseline-stress-summary.json reports/stress-summary.json --tolerance 20 --md diff.md
// Exit: 0 no regression, 1 regression, 2 bad input.
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const fmt = (v) => (v === undefined || v === null ? "-" : `${v < 10 ? v.toFixed(1) : Math.round(v)} ms`);

/**
 * A p95 or p99 counts as a regression when it is worse by more than `tolerance` percent AND by more than `minMs`
 * (so 2 ms -> 3 ms, +50%, is not reported). Error rate regresses when it rises by more than `maxErrorIncrease`.
 */
export function compare(base, cur, { tolerance = 20, minMs = 10, maxErrorIncrease = 0.005 } = {}) {
  const rows = [];
  const regressions = [];
  const names = [...new Set([...Object.keys(base.endpoints || {}), ...Object.keys(cur.endpoints || {})])].sort();
  for (const name of names) {
    const b = base.endpoints?.[name];
    const c = cur.endpoints?.[name];
    if (!b || !c) {
      rows.push({ name, status: b ? "missing in current run" : "new endpoint", base: b, cur: c });
      continue;
    }
    let status = "ok";
    for (const stat of ["p95", "p99"]) {
      if (b[stat] === undefined || c[stat] === undefined) continue;
      const delta = c[stat] - b[stat];
      const change = b[stat] > 0 ? (delta / b[stat]) * 100 : delta > 0 ? Infinity : 0;
      if (change > tolerance && delta > minMs) {
        status = "regressed";
        regressions.push(`${name} ${stat} ${fmt(b[stat])} -> ${fmt(c[stat])} (+${change === Infinity ? "∞" : change.toFixed(0)}%)`);
      } else if (status === "ok" && change < -tolerance && -delta > minMs) {
        status = "improved";
      }
    }
    rows.push({ name, status, base: b, cur: c });
  }
  const eb = base.failedRate ?? 0;
  const ec = cur.failedRate ?? 0;
  if (ec - eb > maxErrorIncrease) regressions.push(`error rate ${(eb * 100).toFixed(2)}% -> ${(ec * 100).toFixed(2)}%`);
  if (base.passed && cur.passed === false) regressions.push("thresholds passed in the baseline but failed now");
  return { rows, regressions };
}

export function toMarkdown({ rows, regressions }, { tolerance = 20 } = {}) {
  const icon = { ok: "", improved: "faster", regressed: "**slower**", "new endpoint": "new", "missing in current run": "missing" };
  const lines = [
    `### Performance vs baseline: ${regressions.length ? `**${regressions.length} regression${regressions.length > 1 ? "s" : ""}**` : "no regressions"}`,
    "",
    `| Endpoint | p95 before | p95 now | p99 before | p99 now | |`,
    "|---|---|---|---|---|---|",
    ...rows.map((r) => `| ${r.name} | ${fmt(r.base?.p95)} | ${fmt(r.cur?.p95)} | ${fmt(r.base?.p99)} | ${fmt(r.cur?.p99)} | ${icon[r.status] ?? r.status} |`),
    "",
    regressions.length ? regressions.map((r) => `- ${r}`).join("\n") : `Every endpoint is within ${tolerance}% of the baseline.`,
    "",
  ];
  return lines.join("\n");
}

function main(argv) {
  const args = { tolerance: 20, minMs: 10 };
  const files = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--tolerance") args.tolerance = Number(argv[++i]);
    else if (a === "--min-ms") args.minMs = Number(argv[++i]);
    else if (a === "--md") args.md = argv[++i];
    else files.push(a);
  }
  if (files.length !== 2 || !(args.tolerance >= 0) || !(args.minMs >= 0)) {
    console.error("usage: compare.mjs BASELINE.json CURRENT.json [--tolerance PCT] [--min-ms MS] [--md OUT.md]");
    return 2;
  }
  let base, cur;
  try {
    [base, cur] = files.map((f) => JSON.parse(readFileSync(f, "utf8")));
  } catch (e) {
    console.error(`compare: ${e.message}`);
    return 2;
  }
  const result = compare(base, cur, args);
  const md = toMarkdown(result, args);
  console.log(md);
  if (args.md) writeFileSync(args.md, md);
  return result.regressions.length ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(main(process.argv.slice(2)));
export { main };

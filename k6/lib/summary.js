import { TRACK } from "./profiles.js";

// Turns k6's end-of-test data into the files CI needs. Pure JS: used by handleSummary in k6 and tested with Node.

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const ms = (v) => (v === undefined ? "-" : `${v < 10 ? v.toFixed(1) : Math.round(v)} ms`);
const pct = (v) => (v === undefined ? "-" : `${(v * 100).toFixed(2)}%`);

/** Every threshold k6 evaluated: [{metric, rule, ok}] */
export function thresholds(data) {
  const out = [];
  for (const [metric, m] of Object.entries(data.metrics || {})) {
    for (const [rule, r] of Object.entries(m.thresholds || {})) if (rule !== TRACK) out.push({ metric, rule, ok: !!r.ok });
  }
  return out.sort((a, b) => Number(a.ok) - Number(b.ok) || a.metric.localeCompare(b.metric));
}

/** Per-endpoint latency from the tagged sub-metrics, e.g. http_req_duration{name:get_event}. */
export function endpoints(data) {
  const out = {};
  for (const [metric, m] of Object.entries(data.metrics || {})) {
    const match = /^http_req_duration\{name:([^}]+)\}$/.exec(metric);
    if (!match) continue;
    const v = m.values || {};
    const count = data.metrics[`http_reqs{name:${match[1]}}`]?.values?.count;
    out[match[1]] = { count, avg: v.avg, p90: v["p(90)"], p95: v["p(95)"], p99: v["p(99)"], max: v.max };
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

export function digest(data, meta = {}) {
  const v = (name, key) => data.metrics?.[name]?.values?.[key];
  const th = thresholds(data);
  return {
    profile: meta.profile,
    baseUrl: meta.baseUrl,
    finishedAt: meta.finishedAt,
    passed: th.every((t) => t.ok),
    durationSeconds: data.state?.testRunDurationMs ? data.state.testRunDurationMs / 1000 : undefined,
    requests: v("http_reqs", "count"),
    rps: v("http_reqs", "rate"),
    failedRate: v("http_req_failed", "rate"),
    checksRate: v("checks", "rate"),
    p95: v("http_req_duration", "p(95)"),
    p99: v("http_req_duration", "p(99)"),
    vusMax: v("vus_max", "max") ?? v("vus_max", "value"),
    bookings: { created: v("bookings_created", "count") || 0, soldOut: v("bookings_sold_out", "count") || 0 },
    endpoints: endpoints(data),
    thresholds: th,
  };
}

export function junit(d) {
  const cases = d.thresholds.map((t) => {
    const name = esc(`${t.metric}: ${t.rule}`);
    return t.ok ? `    <testcase classname="k6.${esc(d.profile)}" name="${name}"/>`
                : `    <testcase classname="k6.${esc(d.profile)}" name="${name}"><failure message="threshold crossed: ${name}"/></testcase>`;
  });
  const failures = d.thresholds.filter((t) => !t.ok).length;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n  <testsuite name="k6 ${esc(d.profile)} thresholds" tests="${d.thresholds.length}" failures="${failures}" time="${d.durationSeconds ?? 0}">\n${cases.join("\n")}\n  </testsuite>\n</testsuites>\n`;
}

export function text(d) {
  const lines = [
    `k6 ${d.profile}: ${d.passed ? "PASSED" : "FAILED"}  ${d.requests ?? 0} requests, ${(d.rps ?? 0).toFixed(1)} req/s, ` +
      `p95 ${ms(d.p95)}, errors ${pct(d.failedRate)}, checks ${pct(d.checksRate)}`,
    `  bookings: ${d.bookings.created} created, ${d.bookings.soldOut} sold out`,
    "  endpoint            count      p95      p99      max",
  ];
  for (const [name, e] of Object.entries(d.endpoints)) {
    lines.push(`  ${name.padEnd(18)}${String(e.count ?? "-").padStart(6)}${ms(e.p95).padStart(9)}${ms(e.p99).padStart(9)}${ms(e.max).padStart(9)}`);
  }
  const failed = d.thresholds.filter((t) => !t.ok);
  if (failed.length) {
    lines.push("  thresholds crossed:");
    for (const t of failed) lines.push(`    ✗ ${t.metric}  ${t.rule}`);
  } else {
    lines.push(`  all ${d.thresholds.length} thresholds met`);
  }
  return lines.join("\n") + "\n";
}

export function markdown(d) {
  const rows = Object.entries(d.endpoints).map(([n, e]) => `| ${n} | ${e.count ?? "-"} | ${ms(e.p95)} | ${ms(e.p99)} | ${ms(e.max)} |`);
  const failed = d.thresholds.filter((t) => !t.ok).map((t) => `- ✗ \`${t.metric}\` ${t.rule}`);
  return [
    `### k6 ${d.profile}: ${d.passed ? "passed" : "**failed**"}`,
    "",
    `${d.requests ?? 0} requests at ${(d.rps ?? 0).toFixed(1)} req/s, p95 ${ms(d.p95)}, errors ${pct(d.failedRate)}, ` +
      `${d.bookings.created} bookings (${d.bookings.soldOut} sold out).`,
    "",
    "| Endpoint | Requests | p95 | p99 | Max |",
    "|---|---|---|---|---|",
    ...rows,
    "",
    failed.length ? `Thresholds crossed:\n${failed.join("\n")}` : `All ${d.thresholds.length} thresholds met.`,
    "",
  ].join("\n");
}

export function html(d) {
  const rows = Object.entries(d.endpoints).map(([n, e]) => `<tr><td>${esc(n)}</td><td>${e.count ?? "-"}</td><td>${ms(e.p95)}</td><td>${ms(e.p99)}</td><td>${ms(e.max)}</td></tr>`).join("");
  const th = d.thresholds.map((t) => `<li class="${t.ok ? "ok" : "bad"}"><span>${t.ok ? "met" : "crossed"}</span><code>${esc(t.metric)}</code> ${esc(t.rule)}</li>`).join("");
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>k6 ${esc(d.profile)} report</title><style>
body{margin:0;font:15px/1.5 system-ui,sans-serif;color:#1d2533;background:#f5f6f8}main{max-width:960px;margin:0 auto;padding:36px 22px}
h1{font-size:26px;margin:0 0 4px}.verdict{display:inline-block;padding:2px 10px;border-radius:4px;color:#fff;font-size:14px;vertical-align:middle;margin-left:8px;background:${d.passed ? "#2f8a57" : "#c8392b"}}
p.sub{color:#5b6576;margin:0 0 24px}.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:1px;background:#e0e3e8;border:1px solid #e0e3e8;border-radius:6px;overflow:hidden;margin-bottom:28px}
.kpis div{background:#fff;padding:12px 14px}.kpis b{display:block;font-size:22px}.kpis span{font-size:13px;color:#5b6576}
table{width:100%;border-collapse:collapse;background:#fff;border:1px solid #e0e3e8;margin-bottom:28px}th,td{padding:8px 12px;border-bottom:1px solid #e0e3e8;text-align:right;font-variant-numeric:tabular-nums}
th:first-child,td:first-child{text-align:left}th{font-size:12px;color:#5b6576}ul{list-style:none;padding:0;margin:0;background:#fff;border:1px solid #e0e3e8}
li{padding:7px 12px;border-bottom:1px solid #e0e3e8;font-size:14px}li span{display:inline-block;width:62px;font-size:12px;font-weight:600}li.ok span{color:#2f8a57}li.bad{background:#fdf1ef}li.bad span{color:#c8392b}
code{font:13px ui-monospace,Menlo,Consolas,monospace;margin-right:6px}h2{font-size:17px;margin:0 0 10px}</style></head><body><main>
<h1>k6 ${esc(d.profile)} test<span class="verdict">${d.passed ? "passed" : "failed"}</span></h1>
<p class="sub">${esc(d.baseUrl || "")} · ${esc(d.finishedAt || "")}</p>
<div class="kpis"><div><b>${d.requests ?? 0}</b><span>requests</span></div><div><b>${(d.rps ?? 0).toFixed(1)}</b><span>requests / s</span></div>
<div><b>${ms(d.p95)}</b><span>p95 latency</span></div><div><b>${pct(d.failedRate)}</b><span>failed requests</span></div>
<div><b>${d.bookings.created}</b><span>bookings made</span></div><div><b>${d.vusMax ?? "-"}</b><span>max virtual users</span></div></div>
<h2>Latency by endpoint</h2><table><thead><tr><th>Endpoint</th><th>Requests</th><th>p95</th><th>p99</th><th>Max</th></tr></thead><tbody>${rows}</tbody></table>
<h2>Thresholds</h2><ul>${th}</ul></main></body></html>`;
}

/** handleSummary result: console text plus report files. */
export function buildSummary(data, meta) {
  const d = digest(data, meta);
  const dir = meta.outDir || "reports";
  return {
    stdout: text(d),
    [`${dir}/${meta.profile}-summary.json`]: JSON.stringify(d, null, 2),
    [`${dir}/${meta.profile}-junit.xml`]: junit(d),
    [`${dir}/${meta.profile}-report.html`]: html(d),
    [`${dir}/${meta.profile}-summary.md`]: markdown(d),
  };
}

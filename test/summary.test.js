import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSummary, digest, endpoints, junit, markdown, text, thresholds } from "../k6/lib/summary.js";

const DATA = {
  state: { testRunDurationMs: 30000 },
  metrics: {
    http_reqs: { values: { count: 900, rate: 30 } },
    http_req_failed: { values: { rate: 0.002 }, thresholds: { "rate<0.01": { ok: true } } },
    http_req_duration: { values: { "p(95)": 120, "p(99)": 300 } },
    checks: { values: { rate: 0.999 }, thresholds: { "rate>0.99": { ok: true } } },
    "http_req_duration{name:get_event}": { values: { avg: 8, "p(90)": 10, "p(95)": 12, "p(99)": 20, max: 31 }, thresholds: { "p(95)<250": { ok: true } } },
    "http_reqs{name:get_event}": { values: { count: 400 }, thresholds: { "count>=0": { ok: true } } },
    "http_req_duration{name:create_booking}": { values: { avg: 700, "p(95)": 1265, "p(99)": 1377, max: 1468 }, thresholds: { "p(95)<1000": { ok: false }, "p(99)<2000": { ok: true } } },
    "http_reqs{name:create_booking}": { values: { count: 50 }, thresholds: { "count>=0": { ok: true } } },
    bookings_created: { values: { count: 45 } },
    bookings_sold_out: { values: { count: 5 } },
    vus_max: { values: { max: 40 } },
  },
};

test("thresholds: failures first, tracking thresholds hidden", () => {
  const t = thresholds(DATA);
  assert.deepEqual(t[0], { metric: "http_req_duration{name:create_booking}", rule: "p(95)<1000", ok: false });
  assert.equal(t.length, 5);
  assert.ok(!t.some((x) => x.rule === "count>=0"));
});

test("endpoints come from tagged sub-metrics, with counts", () => {
  assert.deepEqual(Object.keys(endpoints(DATA)), ["create_booking", "get_event"]);
  assert.deepEqual(endpoints(DATA).get_event, { count: 400, avg: 8, p90: 10, p95: 12, p99: 20, max: 31 });
});

test("digest, text, markdown and junit agree on the verdict", () => {
  const d = digest(DATA, { profile: "stress" });
  assert.equal(d.passed, false);
  assert.deepEqual([d.requests, d.rps, d.vusMax, d.bookings.created, d.durationSeconds], [900, 30, 40, 45, 30]);
  assert.match(text(d), /k6 stress: FAILED/);
  assert.match(text(d), /✗ http_req_duration\{name:create_booking\}  p\(95\)<1000/);
  assert.match(markdown(d), /\| create_booking \| 50 \| 1265 ms \| 1377 ms \| 1468 ms \|/);
  const x = junit(d);
  assert.match(x, /tests="5" failures="1"/);
  assert.match(x, /p\(95\)&lt;1000/, "XML special characters are escaped");
  assert.equal((x.match(/<failure /g) || []).length, 1);
});

test("a run with every threshold met passes", () => {
  const ok = structuredClone(DATA);
  ok.metrics["http_req_duration{name:create_booking}"].thresholds["p(95)<1000"].ok = true;
  const d = digest(ok, { profile: "load" });
  assert.equal(d.passed, true);
  assert.match(text(d), /all 5 thresholds met/);
});

test("buildSummary writes every report under the profile name", () => {
  const out = buildSummary(DATA, { profile: "spike", outDir: "out" });
  assert.deepEqual(Object.keys(out).sort(), ["out/spike-junit.xml", "out/spike-report.html", "out/spike-summary.json", "out/spike-summary.md", "stdout"]);
  assert.equal(JSON.parse(out["out/spike-summary.json"]).profile, "spike");
  assert.match(out["out/spike-report.html"], /<span class="verdict">failed<\/span>/);
});

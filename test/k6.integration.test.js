// Runs real k6 against the real app. Skipped when k6 is not installed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp } from "./helpers.js";

const hasK6 = spawnSync("k6", ["version"]).status === 0;

function k6(base, profile, extra = []) {
  const out = mkdtempSync(join(tmpdir(), "k6-"));
  const env = ["-e", `PROFILE=${profile}`, "-e", `BASE_URL=${base}`, "-e", `OUT_DIR=${out}`, "-e", "RESET=1", ...extra];
  const r = spawnSync("k6", ["run", "--quiet", "--no-usage-report", ...env, "k6/journey.js"], { encoding: "utf8" });
  const summary = JSON.parse(readFileSync(join(out, `${profile}-summary.json`), "utf8"));
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, summary, junit: readFileSync(join(out, `${profile}-junit.xml`), "utf8") };
}

test("smoke passes against the healthy app and covers every endpoint", { skip: !hasK6 && "k6 not installed", timeout: 120_000 }, async () => {
  const app = await startApp();
  try {
    const r = k6(app.base, "smoke", ["-e", "SCALE=0.5", "-e", "THINK=0.3"]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.summary.passed, true);
    assert.deepEqual(Object.keys(r.summary.endpoints), ["create_booking", "get_booking", "get_event", "list_events", "login", "search_events"]);
    assert.match(r.junit, /failures="0"/);
  } finally {
    app.stop();
  }
});

test("contention test fails the build when the app oversells", { skip: !hasK6 && "k6 not installed", timeout: 120_000 }, async () => {
  const clean = await startApp();
  const racy = await startApp({ RACE_BUG: "1" });
  try {
    const good = k6(clean.base, "contention", ["-e", "SCALE=0.4"]);
    assert.equal(good.code, 0, good.stdout + good.stderr);
    const bad = k6(racy.base, "contention", ["-e", "SCALE=0.4"]);
    assert.equal(bad.code, 99, "k6 exits 99 when a threshold is crossed");
    assert.deepEqual(bad.summary.thresholds.filter((t) => !t.ok).map((t) => t.metric), ["data_integrity"]);
    assert.match(bad.stderr + bad.stdout, /seats booked but only \d+ counted as sold/);
  } finally {
    clean.stop();
    racy.stop();
  }
});

test("stress test pins the global-lock bottleneck on the booking endpoint", { skip: !hasK6 && "k6 not installed", timeout: 240_000 }, async () => {
  const app = await startApp({ LOCK_BUG: "1" });
  try {
    const r = k6(app.base, "stress", ["-e", "SCALE=0.2", "-e", "THINK=0.2"]);
    assert.equal(r.code, 99);
    const crossed = r.summary.thresholds.filter((t) => !t.ok).map((t) => t.metric);
    assert.ok(crossed.includes("http_req_duration{name:create_booking}"), crossed.join(", "));
    assert.ok(!crossed.some((m) => /get_event|list_events|search_events/.test(m)), "reads are unaffected");
  } finally {
    app.stop();
  }
});

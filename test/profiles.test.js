import { test } from "node:test";
import assert from "node:assert/strict";
import { BUDGETS, ENDPOINTS, TRACK, profile } from "../k6/lib/profiles.js";

const NAMES = ["smoke", "load", "stress", "spike", "soak", "contention"];
const seconds = (d) => Number(d.replace(/s$/, ""));
const totalSeconds = (opts) => Object.values(opts.scenarios).reduce((n, s) => n + (s.duration ? seconds(s.duration) : s.stages.reduce((m, st) => m + seconds(st.duration), 0)), 0);

test("every profile has one scenario, per-endpoint thresholds and the integrity check", () => {
  for (const name of NAMES) {
    const o = profile(name);
    assert.equal(Object.keys(o.scenarios).length, 1, name);
    assert.deepEqual(o.thresholds.data_integrity, ["rate==1"], name);
    assert.deepEqual(o.thresholds.http_req_failed, ["rate<0.01"], name);
    for (const ep of ENDPOINTS) {
      assert.ok(o.thresholds[`http_req_duration{name:${ep}}`], `${name}: latency budget for ${ep}`);
      assert.deepEqual(o.thresholds[`http_reqs{name:${ep}}`], [TRACK]);
    }
    assert.ok(o.summaryTrendStats.includes("p(99)"));
  }
});

test("SCALE stretches and shrinks durations, never below one second", () => {
  assert.equal(totalSeconds(profile("load")), 270);
  assert.equal(totalSeconds(profile("load", { scale: 0.1 })), 27);
  assert.equal(totalSeconds(profile("soak", { scale: 2 })), 3600);
  assert.equal(profile("smoke", { scale: 0.001 }).scenarios.smoke.duration, "1s");
  assert.throws(() => profile("smoke", { scale: 0 }), /SCALE/);
  assert.throws(() => profile("smoke", { scale: NaN }), /SCALE/);
});

test("stress is an open model with an abort switch and looser budgets", () => {
  const s = profile("stress");
  assert.equal(s.scenarios.stress.executor, "ramping-arrival-rate");
  assert.deepEqual(s.scenarios.stress.stages.map((x) => x.target), [10, 20, 40, 60, 80, 0]);
  assert.equal(s.thresholds.http_req_duration[0].abortOnFail, true);
  assert.deepEqual(s.thresholds["http_req_duration{name:create_booking}"], [`p(95)<${BUDGETS.create_booking[0] * 2}`, `p(99)<${BUDGETS.create_booking[1] * 2}`]);
  assert.deepEqual(profile("load").thresholds["http_req_duration{name:create_booking}"], ["p(95)<500", "p(99)<1000"]);
});

test("spike jumps to 150 users, contention pins everyone to one event", () => {
  assert.equal(Math.max(...profile("spike").scenarios.spike.stages.map((s) => s.target)), 150);
  assert.deepEqual(profile("contention").scenarios.contention.env, { HOT_EVENT: "1" });
  assert.throws(() => profile("nope"), /unknown PROFILE "nope"/);
});

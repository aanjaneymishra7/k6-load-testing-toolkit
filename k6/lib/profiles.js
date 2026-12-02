// Load profiles. Pure functions (no k6 imports) so they are unit-tested with Node as well as used by k6.
//
// SCALE shrinks or stretches every duration (CI uses a small SCALE so the whole matrix runs in minutes).

export const ENDPOINTS = ["list_events", "search_events", "get_event", "login", "create_booking", "get_booking"];

// A threshold that always passes. It exists only to make k6 keep the tagged sub-metric; reports hide it.
export const TRACK = "count>=0";

const dur = (seconds, scale) => `${Math.max(1, Math.round(seconds * scale))}s`;

// Latency budgets per endpoint (p95 / p99, ms). Writes are allowed to be slower than reads.
export const BUDGETS = {
  list_events: [300, 600],
  search_events: [300, 600],
  get_event: [250, 500],
  login: [400, 800],
  create_booking: [500, 1000],
  get_booking: [250, 500],
};

function endpointThresholds(factor = 1) {
  const t = {};
  for (const name of ENDPOINTS) {
    const [p95, p99] = BUDGETS[name];
    t[`http_req_duration{name:${name}}`] = [`p(95)<${p95 * factor}`, `p(99)<${p99 * factor}`];
    t[`http_reqs{name:${name}}`] = [TRACK];      // k6 only reports per-tag counts for metrics that have a threshold
  }
  return t;
}

const COMMON = {
  http_req_failed: ["rate<0.01"],               // 409 "sold out" is an expected answer, not a failure (see journey.js)
  checks: ["rate>0.99"],
  booking_success: ["rate>0.95"],               // bookings that got a correct answer (201, or 409 when really sold out)
  data_integrity: ["rate==1"],                  // no event oversold, every booked seat accounted for
};

export function profile(name, { scale = 1 } = {}) {
  if (!(scale > 0)) throw new Error(`SCALE must be a positive number, got ${scale}`);
  const base = { summaryTrendStats: ["avg", "min", "med", "max", "p(90)", "p(95)", "p(99)"], thresholds: { ...COMMON, ...endpointThresholds() } };
  switch (name) {
    case "smoke":   // does the script and the system work at all?
      return { ...base, scenarios: { smoke: { executor: "constant-vus", vus: 2, duration: dur(30, scale) } } };

    case "load":    // expected peak traffic: ramp up, hold, ramp down
      return {
        ...base,
        scenarios: {
          load: {
            executor: "ramping-vus", startVUs: 0, gracefulRampDown: "10s",
            stages: [{ duration: dur(60, scale), target: 30 }, { duration: dur(180, scale), target: 30 }, { duration: dur(30, scale), target: 0 }],
          },
        },
      };

    case "stress":  // keep adding arrivals until it breaks; open model so a slow server can't slow the test down
      return {
        ...base,
        thresholds: {
          ...base.thresholds,
          ...endpointThresholds(2),
          // stop early once it is clearly broken, instead of hammering a dead system
          http_req_duration: [{ threshold: "p(95)<3000", abortOnFail: true, delayAbortEval: "10s" }],
        },
        scenarios: {
          stress: {
            executor: "ramping-arrival-rate", startRate: 5, timeUnit: "1s", preAllocatedVUs: 50, maxVUs: 400,
            stages: [10, 20, 40, 60, 80].map((target) => ({ duration: dur(60, scale), target })).concat([{ duration: dur(30, scale), target: 0 }]),
          },
        },
      };

    case "spike":   // sudden burst (a sale opens) and recovery
      return {
        ...base,
        thresholds: { ...base.thresholds, ...endpointThresholds(3) },
        scenarios: {
          spike: {
            executor: "ramping-vus", startVUs: 5, gracefulRampDown: "10s",
            stages: [{ duration: dur(30, scale), target: 5 }, { duration: dur(10, scale), target: 150 }, { duration: dur(60, scale), target: 150 },
                     { duration: dur(10, scale), target: 5 }, { duration: dur(60, scale), target: 5 }],
          },
        },
      };

    case "soak":    // steady load for a long time: leaks, slow growth, connection exhaustion
      return { ...base, scenarios: { soak: { executor: "constant-vus", vus: 20, duration: dur(1800, scale) } } };

    case "contention": // everyone books the same small event at once: correctness under concurrency
      return { ...base, scenarios: { contention: { executor: "constant-vus", vus: 40, duration: dur(20, scale), env: { HOT_EVENT: "1" } } } };

    default:
      throw new Error(`unknown PROFILE "${name}" (smoke, load, stress, spike, soak, contention)`);
  }
}

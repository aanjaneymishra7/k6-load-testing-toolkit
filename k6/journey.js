// One realistic user journey, run under different load profiles:
//   k6 run -e PROFILE=load -e BASE_URL=http://localhost:3300 k6/journey.js
//
// A user browses events, searches, opens one, logs in (once per VU), books seats and reads the booking back.
// Every request is tagged with an endpoint name, so thresholds and reports are per endpoint, not one blended number.
import http from "k6/http";
import { check, group, sleep, fail } from "k6";
import { SharedArray } from "k6/data";
import { Counter, Rate, Trend } from "k6/metrics";
import exec from "k6/execution";
import { profile } from "./lib/profiles.js";
import { buildSummary } from "./lib/summary.js";

const BASE = (__ENV.BASE_URL || "http://localhost:3300").replace(/\/$/, "");
const PROFILE = __ENV.PROFILE || "smoke";
const THINK = Number(__ENV.THINK ?? 1);                      // multiplier for think time; 0 = no pauses

export const options = profile(PROFILE, { scale: Number(__ENV.SCALE || 1) });

const users = new SharedArray("users", () => JSON.parse(open("../data/users.json")));
const SEARCHES = ["mumbai", "jazz", "fest", "noida", "stand-up", "nothing-matches"];

const bookingSuccess = new Rate("booking_success");
const bookingsCreated = new Counter("bookings_created");
const bookingsSoldOut = new Counter("bookings_sold_out");
const bookingLatency = new Trend("booking_end_to_end", true);
const dataIntegrity = new Rate("data_integrity");

// 409 means "sold out": a correct answer, so it must not count as a failed request
http.setResponseCallback(http.expectedStatuses({ min: 200, max: 399 }, 409));

const json = { headers: { "content-type": "application/json" } };
// no pauses in a contention run: a flash sale is everyone pressing "book" at the same moment
const think = (min, max) => THINK && !__ENV.HOT_EVENT && sleep(THINK * (min + Math.random() * (max - min)));
let token = null;  // one login per VU, reused across iterations like a real session

export function setup() {
  const res = http.get(`${BASE}/health`);
  if (res.status !== 200) fail(`system under test is not up at ${BASE} (status ${res.status})`);
  if (__ENV.RESET === "1") http.post(`${BASE}/api/test/reset`);
  return { startedAt: new Date().toISOString() };
}

function login() {
  const u = users[(exec.vu.idInTest - 1) % users.length];
  const res = http.post(`${BASE}/api/login`, JSON.stringify(u), { ...json, tags: { name: "login" } });
  check(res, { "login: 200 with a token": (r) => r.status === 200 && !!r.json("token") });
  return res.status === 200 ? res.json("token") : null;
}

export default function () {
  let events = [];
  group("browse", () => {
    const res = http.get(`${BASE}/api/events?limit=20`, { tags: { name: "list_events" } });
    check(res, {
      "list: 200": (r) => r.status === 200,
      "list: has events": (r) => r.status === 200 && r.json("items").length > 0,
    });
    if (res.status === 200) events = res.json("items");
    think(0.5, 1.5);

    const q = SEARCHES[Math.floor(Math.random() * SEARCHES.length)];
    const s = http.get(`${BASE}/api/events?q=${q}`, { tags: { name: "search_events" } });
    check(s, {
      "search: 200": (r) => r.status === 200,
      "search: results match the query": (r) => r.status === 200 && r.json("items").every((e) => `${e.name} ${e.city}`.toLowerCase().includes(q)),
    });
  });
  if (!events.length) return;

  const hot = __ENV.HOT_EVENT ? Number(__ENV.HOT_EVENT) : null;
  const pick = hot ? events.find((e) => e.id === hot) : events[Math.floor(Math.random() * events.length)];
  group("event page", () => {
    const res = http.get(`${BASE}/api/events/${pick.id}`, { tags: { name: "get_event" } });
    check(res, { "event: 200 and the right event": (r) => r.status === 200 && r.json("id") === pick.id });
    think(1, 3);
  });

  // most visitors only browse; in a contention test everyone tries to book
  if (!hot && Math.random() > 0.4) return;

  group("book", () => {
    token = token || login();
    if (!token) return;
    const auth = { headers: { ...json.headers, authorization: `Bearer ${token}` } };
    const seats = 1 + Math.floor(Math.random() * 4);
    const t0 = Date.now();
    const res = http.post(`${BASE}/api/bookings`, JSON.stringify({ eventId: pick.id, seats }), { ...auth, tags: { name: "create_booking" } });
    const ok = check(res, {
      "book: 201 or 409 sold out": (r) => r.status === 201 || r.status === 409,
      "book: 201 has the right seats and total": (r) => r.status !== 201 || (r.json("seats") === seats && r.json("total") === seats * pick.price),
    });
    bookingSuccess.add(ok);
    if (res.status === 409) bookingsSoldOut.add(1);
    if (res.status !== 201) return;
    bookingsCreated.add(1);

    const back = http.get(`${BASE}/api/bookings/${res.json("id")}`, { ...auth, tags: { name: "get_booking" } });
    check(back, { "booking: readable by its owner": (r) => r.status === 200 && r.json("id") === res.json("id") });
    bookingLatency.add(Date.now() - t0);
  });
  think(1, 2);
}

// After the load: the system must still be consistent. Load that "passes" while corrupting data is a failure.
export function teardown() {
  const res = http.get(`${BASE}/api/stats`, { tags: { name: "stats" } });
  if (res.status !== 200) return;
  const stats = res.json();
  const oversold = stats.events.filter((e) => e.sold > e.capacity);
  const soldTotal = stats.events.reduce((n, e) => n + e.sold, 0);
  dataIntegrity.add(check(null, {
    "integrity: no event oversold": () => oversold.length === 0,
    "integrity: seats sold equals seats in bookings": () => soldTotal === stats.seatsBooked,
  }));
  if (soldTotal !== stats.seatsBooked) console.error(`integrity: ${stats.seatsBooked} seats booked but only ${soldTotal} counted as sold`);
}

export function handleSummary(data) {
  return buildSummary(data, { profile: PROFILE, baseUrl: BASE, finishedAt: new Date().toISOString(), outDir: __ENV.OUT_DIR || "reports" });
}

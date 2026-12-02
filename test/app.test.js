import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { api, login, startApp } from "./helpers.js";

describe("TicketHub API", () => {
  let app;
  before(async () => (app = await startApp()));
  after(() => app.stop());

  test("health, events, search and 404s", async () => {
    assert.equal((await api(app.base, "GET", "/health")).status, 200);
    const list = await api(app.base, "GET", "/api/events?limit=3");
    assert.equal(list.body.items.length, 3);
    assert.equal(list.body.total, 8);
    assert.ok(!("sold" in list.body.items[0]), "internal counters are not exposed");
    const s = await api(app.base, "GET", "/api/events?q=MUMBAI");
    assert.deepEqual(s.body.items.map((e) => e.id), [1, 3]);
    assert.equal((await api(app.base, "GET", "/api/events/999")).status, 404);
    assert.equal((await api(app.base, "GET", "/nope")).status, 404);
  });

  test("login and booking validation", async () => {
    assert.equal((await api(app.base, "POST", "/api/login", { body: { username: "user1", password: "wrong" } })).status, 401);
    assert.equal((await api(app.base, "POST", "/api/login", { body: "{not json" })).status, 400);
    assert.equal((await api(app.base, "POST", "/api/bookings", { body: { eventId: 1, seats: 1 } })).status, 401);
    const token = await login(app.base);
    for (const seats of [0, 5, 1.5, "2"]) assert.equal((await api(app.base, "POST", "/api/bookings", { token, body: { eventId: 2, seats } })).status, 400, `seats=${seats}`);
    assert.equal((await api(app.base, "POST", "/api/bookings", { token, body: { eventId: 99, seats: 1 } })).status, 404);
  });

  test("a booking is priced correctly and only its owner can read it", async () => {
    const a = await login(app.base, 1);
    const b = await login(app.base, 2);
    const res = await api(app.base, "POST", "/api/bookings", { token: a, body: { eventId: 3, seats: 2 } });
    assert.equal(res.status, 201);
    assert.equal(res.body.total, 2 * 1499);
    assert.equal((await api(app.base, "GET", `/api/bookings/${res.body.id}`, { token: a })).status, 200);
    assert.equal((await api(app.base, "GET", `/api/bookings/${res.body.id}`, { token: b })).status, 404, "IDOR: other users get 404");
  });

  test("never oversells under 120 concurrent bookings", async () => {
    await api(app.base, "POST", "/api/test/reset");
    const tokens = await Promise.all(Array.from({ length: 20 }, (_, i) => login(app.base, i + 1)));
    const results = await Promise.all(Array.from({ length: 120 }, (_, i) =>
      api(app.base, "POST", "/api/bookings", { token: tokens[i % 20], body: { eventId: 1, seats: 1 } })));
    assert.equal(results.filter((r) => r.status === 201).length, 40, "exactly the 40 seats of event 1");
    assert.equal(results.filter((r) => r.status === 409).length, 80);
    const stats = (await api(app.base, "GET", "/api/stats")).body;
    assert.equal(stats.events[0].sold, 40);
    assert.equal(stats.seatsBooked, 40);
  });
});

test("RACE_BUG build oversells under the same concurrency", async () => {
  const app = await startApp({ RACE_BUG: "1" });
  try {
    const tokens = await Promise.all(Array.from({ length: 20 }, (_, i) => login(app.base, i + 1)));
    const results = await Promise.all(Array.from({ length: 120 }, (_, i) =>
      api(app.base, "POST", "/api/bookings", { token: tokens[i % 20], body: { eventId: 1, seats: 1 } })));
    const stats = (await api(app.base, "GET", "/api/stats")).body;
    assert.ok(results.filter((r) => r.status === 201).length > 40, "more bookings than seats");
    assert.notEqual(stats.seatsBooked, stats.events[0].sold);
  } finally {
    app.stop();
  }
});

test("LOCK_BUG build serialises bookings for different events", async () => {
  const timeIt = async (env) => {
    const app = await startApp(env);
    try {
      const token = await login(app.base);
      const t0 = Date.now();
      await Promise.all([2, 3, 4, 5, 6, 7, 8, 2, 3, 4].map((eventId) => api(app.base, "POST", "/api/bookings", { token, body: { eventId, seats: 1 } })));
      return Date.now() - t0;
    } finally {
      app.stop();
    }
  };
  const [clean, locked] = [await timeIt({}), await timeIt({ LOCK_BUG: "1" })];
  assert.ok(clean < 150, `clean build handled 10 bookings in ${clean} ms`);
  assert.ok(locked >= 550, `LOCK_BUG build took ${locked} ms: 10 x 60 ms in a single queue`);
});

// TicketHub: a small event-booking API used as the system under test.
// Planted bugs, switched on by environment variables, so the load tests have something real to find:
//   RACE_BUG=1  booking reads the seat count, waits for the "database", then writes it back without a lock -> oversells
//   LOCK_BUG=1  every booking for every event goes through one global lock with a slow critical section -> latency collapses under load
import http from "node:http";
import crypto from "node:crypto";

const RACE_BUG = process.env.RACE_BUG === "1";
const LOCK_BUG = process.env.LOCK_BUG === "1";
const TEST_MODE = process.env.TEST_MODE === "1";
const PASSWORD = "Load#123";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dbDelay = () => sleep(2 + Math.random() * 4);

const EVENT_SEED = [
  ["Indie Night at Blue Frog", "Mumbai", 40, 799],
  ["Stand-up Saturday", "Bengaluru", 120, 499],
  ["Jazz by the Bay", "Mumbai", 300, 1499],
  ["Tech Meetup: Testing at Scale", "Noida", 200, 0],
  ["Classical Evening", "Delhi", 500, 999],
  ["Food Festival Pass", "Pune", 2000, 299],
  ["Startup Pitch Day", "Hyderabad", 250, 199],
  ["Rock Fest Day 1", "Goa", 5000, 2499],
];

let state;
export function reset() {
  state = {
    events: EVENT_SEED.map(([name, city, capacity, price], i) => ({ id: i + 1, name, city, capacity, price, sold: 0 })),
    bookings: new Map(),
    tokens: new Map(),
    nextBooking: 1,
  };
}
reset();

// one lock per event (correct) or one for everything (LOCK_BUG)
const locks = new Map();
async function withLock(key, fn) {
  const prev = locks.get(key) || Promise.resolve();
  let release;
  const mine = new Promise((r) => (release = r));
  locks.set(key, prev.then(() => mine));
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(key) === mine) locks.delete(key);
  }
}

function send(res, status, body) {
  const data = body === undefined ? "" : JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(data) });
  res.end(data);
}

async function readJson(req) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 10_000) throw Object.assign(new Error("body too large"), { status: 413 });
  }
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error("invalid JSON"), { status: 400 });
  }
}

function user(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || "");
  return m ? state.tokens.get(m[1]) : undefined;
}

async function book(event, seats, username) {
  if (RACE_BUG) {
    const soldBefore = event.sold;              // read
    await dbDelay();                            // ...another request can read the same value here
    if (soldBefore + seats > event.capacity) return null;
    event.sold = soldBefore + seats;            // write back a stale count
  } else {
    const ok = await withLock(LOCK_BUG ? "all" : `event:${event.id}`, async () => {
      await (LOCK_BUG ? sleep(40) : dbDelay());
      if (event.sold + seats > event.capacity) return false;
      event.sold += seats;
      return true;
    });
    if (!ok) return null;
  }
  const b = { id: state.nextBooking++, eventId: event.id, seats, total: seats * event.price, user: username, createdAt: new Date().toISOString() };
  state.bookings.set(b.id, b);
  return b;
}

export async function handle(req, res) {
  const url = new URL(req.url, "http://x");
  const path = url.pathname;
  try {
    if (req.method === "GET" && path === "/health") return send(res, 200, { ok: true });

    if (req.method === "POST" && path === "/api/login") {
      const { username, password } = await readJson(req);
      if (!/^user\d{1,3}$/.test(username || "") || password !== PASSWORD) return send(res, 401, { error: "invalid credentials" });
      const token = crypto.randomBytes(16).toString("hex");
      state.tokens.set(token, username);
      return send(res, 200, { token });
    }

    if (req.method === "GET" && path === "/api/events") {
      await dbDelay();
      const q = (url.searchParams.get("q") || "").toLowerCase();
      const limit = Math.min(Math.max(parseInt(url.searchParams.get("limit") || "20", 10) || 20, 1), 50);
      const items = state.events.filter((e) => !q || e.name.toLowerCase().includes(q) || e.city.toLowerCase().includes(q));
      return send(res, 200, { items: items.slice(0, limit).map(({ sold, capacity, ...e }) => ({ ...e, available: capacity - sold })), total: items.length });
    }

    let m = /^\/api\/events\/(\d+)$/.exec(path);
    if (req.method === "GET" && m) {
      await dbDelay();
      const e = state.events.find((x) => x.id === Number(m[1]));
      if (!e) return send(res, 404, { error: "event not found" });
      const { sold, capacity, ...rest } = e;
      return send(res, 200, { ...rest, capacity, available: capacity - sold });
    }

    if (req.method === "POST" && path === "/api/bookings") {
      const u = user(req);
      if (!u) return send(res, 401, { error: "login required" });
      const { eventId, seats } = await readJson(req);
      if (!Number.isInteger(seats) || seats < 1 || seats > 4) return send(res, 400, { error: "seats must be 1-4" });
      const e = state.events.find((x) => x.id === eventId);
      if (!e) return send(res, 404, { error: "event not found" });
      const b = await book(e, seats, u);
      if (!b) return send(res, 409, { error: "not enough seats left" });
      const { user: _, ...out } = b;
      return send(res, 201, out);
    }

    m = /^\/api\/bookings\/(\d+)$/.exec(path);
    if (req.method === "GET" && m) {
      const u = user(req);
      if (!u) return send(res, 401, { error: "login required" });
      const b = state.bookings.get(Number(m[1]));
      if (!b || b.user !== u) return send(res, 404, { error: "booking not found" });
      const { user: _, ...out } = b;
      return send(res, 200, out);
    }

    if (req.method === "GET" && path === "/api/stats") {
      const seatsBooked = [...state.bookings.values()].reduce((n, b) => n + b.seats, 0);
      return send(res, 200, {
        events: state.events.map(({ id, capacity, sold }) => ({ id, capacity, sold })),
        bookings: state.bookings.size,
        seatsBooked,
      });
    }

    if (req.method === "POST" && path === "/api/test/reset" && TEST_MODE) {
      reset();
      return send(res, 204);
    }
    return send(res, 404, { error: "not found" });
  } catch (err) {
    return send(res, err.status || 500, { error: err.status ? err.message : "internal error" });
  }
}

export function createServer() {
  return http.createServer((req, res) => {
    handle(req, res);
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT || 3300);
  createServer().listen(port, () => {
    const bugs = [RACE_BUG && "RACE_BUG", LOCK_BUG && "LOCK_BUG"].filter(Boolean);
    console.log(`TicketHub on http://localhost:${port}${bugs.length ? ` (planted: ${bugs.join(", ")})` : ""}`);
  });
}

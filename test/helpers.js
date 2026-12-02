import { spawn } from "node:child_process";
import { once } from "node:events";
import net from "node:net";

export async function freePort() {
  const srv = net.createServer().listen(0);
  await once(srv, "listening");
  const { port } = srv.address();
  srv.close();
  return port;
}

/** Start app/server.js in its own process (bugs are read from the environment at start-up). */
export async function startApp(env = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, ["app/server.js"], { env: { ...process.env, PORT: String(port), TEST_MODE: "1", ...env }, stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((resolve, reject) => {
    child.stdout.on("data", (d) => String(d).includes("TicketHub on") && resolve());
    child.on("exit", (code) => reject(new Error(`server exited with ${code}`)));
  });
  const base = `http://127.0.0.1:${port}`;
  return { base, port, stop: () => child.kill() };
}

export async function api(base, method, path, { body, token } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
}

export const login = async (base, n = 1) => (await api(base, "POST", "/api/login", { body: { username: `user${n}`, password: "Load#123" } })).body.token;

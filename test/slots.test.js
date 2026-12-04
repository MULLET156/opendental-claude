"use strict";
// Issue #88: a stuck Open Dental request never holds a slot for long; requests nobody waits
// for leave the queue; /health shows slot use.

const test = require("node:test");
const assert = require("node:assert/strict");
const { createClient } = require("../core/odclient");

// A fake Open Dental that never answers some requests (like a 50 s query), answers others at once.
function fakeFetch() {
  const calls = [];
  const f = (url, opts) =>
    new Promise((resolve, reject) => {
      calls.push(url);
      const ok = () => resolve(new Response(JSON.stringify([{ ok: 1 }]), { status: 200, headers: { "content-type": "application/json" } }));
      if (url.includes("/slow")) {
        opts.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: opts.signal.reason?.name || "AbortError" })), { once: true });
        return; // never answers by itself
      }
      ok();
    });
  f.calls = calls;
  return f;
}

// The gateway's server keeps the process alive; here a timer does (the client's own timers don't).
const keepAlive = (t) => {
  const k = setInterval(() => {}, 50);
  t.after(() => clearInterval(k));
};

test("a stuck request frees its slot when its time runs out; queued requests then run", async (t) => {
  keepAlive(t);
  const f = fakeFetch();
  const od = createClient({ baseUrl: "http://127.0.0.1:30223/api/v1", developerKey: "devkey1234", customerKey: "custkey1234", concurrency: 2, timeoutMs: 300, queueTimeoutMs: 2000, fetch: f });
  const slow = [od.request("GET", "/slow"), od.request("GET", "/slow")];
  await new Promise((r) => setTimeout(r, 20));
  const s = od.stats();
  assert.equal(s.inUse, 2);
  assert.equal(s.limit, 2);
  const quick = od.request("GET", "/providers"); // waits behind the two stuck ones
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(od.stats().waiting, 1);
  for (const p of slow) await assert.rejects(p, (e) => e.code === "unreachable" && /timed out/.test(e.message));
  assert.deepEqual(await quick, [{ ok: 1 }], "ran once a slot was free");
  assert.deepEqual(od.stats().inUse, 0);
});

test("a request that waits too long for a slot is answered busy; one whose caller left never runs", async (t) => {
  keepAlive(t);
  const f = fakeFetch();
  const od = createClient({ baseUrl: "http://127.0.0.1:30223/api/v1", developerKey: "devkey1234", customerKey: "custkey1234", concurrency: 1, timeoutMs: 1000, queueTimeoutMs: 100, fetch: f });
  const stuck = od.request("GET", "/slow");
  await assert.rejects(od.request("GET", "/providers"), (e) => e.code === "busy");
  const gone = new AbortController();
  const p = od.request("GET", "/patients", { signal: gone.signal });
  gone.abort();
  await assert.rejects(p, (e) => e.code === "cancelled");
  // The caller of the running one leaves too: it is cut off and the slot is free at once.
  const g2 = new AbortController();
  const f2 = fakeFetch();
  const od2 = createClient({ baseUrl: "http://127.0.0.1:30223/api/v1", developerKey: "devkey1234", customerKey: "custkey1234", concurrency: 1, timeoutMs: 5000, fetch: f2 });
  const running = od2.request("GET", "/slow", { signal: g2.signal });
  await new Promise((r) => setTimeout(r, 20));
  g2.abort();
  await assert.rejects(running, (e) => e.code === "cancelled");
  assert.equal(od2.stats().inUse, 0);
  assert.ok(!f.calls.some((u) => u.includes("/patients")), "never sent");
  await assert.rejects(stuck);
});

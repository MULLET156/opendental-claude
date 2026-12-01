"use strict";
/**
 * Demo or real Open Dental (CONTRACT.md §1, Ryan 2026-11-30): detected, never set by hand.
 *
 * The shared demo Open Dental (ghcr.io/mullet156/opendental-demo) marks every answer with
 * the header "X-TDC-OpenDental: demo". Real Open Dental never sends it. The gateway looks
 * at every answer it gets from Open Dental, and checks once at start and every 5 minutes
 * when nothing else has asked, so its /health always says:
 *   "demo"     the last answer came from the demo Open Dental
 *   "real"     the last answer came from a real Open Dental
 *   "not-set"  no keys yet, or Open Dental not reached since the gateway started
 * The gateway restarts whenever its Open Dental settings change, which starts over at
 * "not-set", so a switch from demo to real can't keep the old answer.
 */

const HEADER = "x-tdc-opendental";

/**
 * The demo Open Dental accepts any keys. When the Dashboard picks the demo it sends only
 * its address (CONTRACT §8, #145), so the gateway uses these stand-ins. A real Open Dental
 * rejects them, and then the gateway says "not-set", as if it had no keys.
 */
const DEMO_KEYS = { developerKey: "tdc-demo-only", customerKey: "tdc-demo-only" };

/** The Open Dental settings to use from an env: real keys, or the demo stand-ins when only an address is set. */
function odSettings(e) {
  const keys = !!(e.OD_DEVELOPER_KEY && e.OD_CUSTOMER_KEY);
  if (!keys && !e.OD_BASE_URL) return null;
  return {
    baseUrl: e.OD_BASE_URL,
    developerKey: keys ? e.OD_DEVELOPER_KEY : DEMO_KEYS.developerKey,
    customerKey: keys ? e.OD_CUSTOMER_KEY : DEMO_KEYS.customerKey,
    plan: e.OD_API_PLAN || "standard",
    demoKeys: !keys,
  };
}

/**
 * Is the Open Dental at these settings the demo? One harmless call (the provider list).
 * Returns { demo: boolean, ok: boolean, error }.
 */
async function probeDemo(settings, createClient) {
  let demo = false;
  try {
    const { demoKeys, ...opts } = settings;
    const od = createClient({ ...opts, maxRows: 5, onResponse: (h) => (demo = String((h.get ? h.get(HEADER) : h[HEADER]) || "").trim().toLowerCase() === "demo") });
    await od.request("GET", "/providers");
    return { demo, ok: true };
  } catch (error) {
    return { demo, ok: false, error };
  }
}

function createDetector({ now = () => Date.now() } = {}) {
  let value = "not-set";
  let at = 0;
  return {
    /** Called with the headers of every Open Dental answer below 500. */
    observe(headers) {
      const h = headers && typeof headers.get === "function" ? headers.get(HEADER) : headers && headers[HEADER];
      value = String(h || "").trim().toLowerCase() === "demo" ? "demo" : "real";
      at = now();
    },
    value: () => value,
    lastSeenAt: () => at,
  };
}

/**
 * Ask Open Dental something harmless (the provider list, no patient data) when nothing
 * has been heard from it for everyMs. Returns stop().
 */
function startProbe({ od, detector, everyMs = 5 * 60 * 1000, now = () => Date.now(), log = () => {} }) {
  const probe = () => {
    if (now() - detector.lastSeenAt() < everyMs && detector.lastSeenAt() > 0) return;
    od.request("GET", "/providers").catch((e) => log(`Open Dental check: ${e.message}`));
  };
  probe();
  const t = setInterval(probe, everyMs);
  if (t.unref) t.unref();
  return () => clearInterval(t);
}

module.exports = { createDetector, startProbe, odSettings, probeDemo, DEMO_KEYS, HEADER };

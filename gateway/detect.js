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

module.exports = { createDetector, startProbe, HEADER };

# Demo Open Dental

One **invented** dental practice that answers like Open Dental's API Service. The whole TDC Office suite uses it for building, testing and trying things out: the real gateway connects to it instead of a real Open Dental. Nothing in it is a real patient.

- **Image:** `ghcr.io/mullet156/opendental-demo` (port `30223`, data in `/config`). In the one-file install it's included, and the Dental Dashboard's **Try it with the demo database** points the gateway at it.
- **On a laptop:** `npm run demo` starts it together with the gateway and test keys (see the main README).
- **What's in it:** about 75 patients, today's schedule and the next three weeks, treatment plans, insurance plans and benefits, x-ray history, lab cases, three providers, and two years of production, claims, payments, adjustments, balances and recalls.
- **How the gateway knows:** every answer carries `X-TDC-OpenDental: demo`. The gateway's `/health` then says `"opendental": "demo"`, and the Dashboard shows the **Demo data** badge.
- **Any keys work.** With only its address, the gateway uses stand-in keys.
- **Reports:** each report's query carries a label (`/* tdc-report:<name> v1 {...} */`); the demo answers by the label, in the real report's columns. Custom SQL is refused (there's no database).
- **Writes work** (notes, treatment plans, priorities, procedure status, tooth chart, lab cases, commlogs) and are kept in `/config/demo-state.json`.
- **Reset:** `POST /api/v1/tdc-demo/reset`, or **Reset demo data** in the Dashboard (through the gateway).
- **Today moves with the calendar.** Until something is written it's rebuilt each day; after a write, the saved data shifts by whole weeks so nothing written is lost.

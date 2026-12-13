# Working on this repository

**GitHub (`MULLET156/opendental-claude`, branch `main`) is the master copy.** Make every change here, never in a downloaded copy, a Drive copy, or a local folder. Before changing anything, get the latest `main`; if someone mentions changes made elsewhere, ask for them and merge them into `main` rather than publishing a separate version.

## Rules

- No dependencies: plain Node.js 20+, built-in modules only.
- No real patient data anywhere (code, tests, issues, logs).
- Change tools must be marked as changes (`readOnlyHint: false`), refuse to run unless their setting is on ("Allow schedule changes" → `allowWrites`, "Allow chart changes" → `allowChartChanges`), validate every input, and check targets belong to the named patient. Never sign plans. Notes are signed only by the gateway's `sign_note` action for Smart Notes, on the note's own provider's tap, with the text they saw and a line saying who signed (Ryan, 2026-12-12, dental-office-suite#5); the gateway refuses `isSigned` anywhere else, and the connector's tools never sign.
- New reports go in `core/reports.js` with typed parameters; never paste caller input into SQL. Every report also gets a demo answer in `opendental-demo/fake-reports.js` (a test checks it).
- Build and test against the demo Open Dental (`npm run demo`), never the office one; only invented data in `opendental-demo/`.
- **The Windows install keeps step with the gateway** (Ryan, 2026-12-04). It's the install option for other offices; Docker/TrueNAS is TDC's. When a gateway change adds or changes a preset, a setting (an environment variable), or something an office has to set up, update in the same pull request:
  - `gateway/windows/setup.ps1` and `setup-helper.js`;
  - `gateway/windows/settings.txt`;
  - `docs/install-gateway-windows.md`;
  - the README's install section.

  A test in `test/windows-setup.test.js` fails if a preset or setting is missing from them. Installed Windows gateways update their code by themselves daily; Setup only has to offer and keep the new settings.
- Keep one version number in `package.json`, `extension/manifest.json` and `plugin/.claude-plugin/plugin.json`. Add a `CHANGELOG.md` entry for every release. When adding connector tools, list them in `extension/manifest.json` `tools` too (a test checks this).

## Branches, pull requests and merging

**Merge as you go** (Ryan, 2026-11-16; see dental-office-suite's CLAUDE.md): work on a short branch, open a pull request, and **merge it yourself** as soon as CI is green (Windows and Linux) and your own checks pass. Don't wait for Ryan. Merge small and often. Never push straight to `main`. Still:

- Changes that **write to Open Dental** are tested live on the test patient **PatNum 8133** (Ryan A. Millet), or on a test medication/record, and the test is reported to Ryan.
  - **Small connector tool changes** (a new or changed tool, a few records at a time): **merge and release first, then live-test** right after the connector updates itself. Ryan doesn't install builds by hand (Ryan, 2026-12-02). If the live test fails, fix it in the next release straight away.
  - **Bigger write changes** (gateway write paths, the lab sync write-back, anything that writes in bulk or changes many patients): live-test before merging, or Ryan does that test first.
- The suite is one repo, `MULLET156/dental-office-suite` (Ryan, 2026-12-12); this repo stays outside it. Requests for this repo come as issues there titled `connector: ...` (or here). The plan is its `plan/` folder: a change to `plan/CONTRACT.md` needs Ryan's OK first (a `Contract change: ...` issue there), and this repo's row in `plan/STATUS.md` is updated by a PR there.

## Check and release

1. `npm test` (all tests must pass) and `npm run build`.
2. Push the branch and open a pull request; CI runs the tests on Windows and Linux. Merge it when green (above).
3. To publish: bump the version (a released version number is never reused), merge, then run the **Release** workflow (Actions tab or `workflow_dispatch`). It builds `opendental-<version>.mcpb`, `opendental-<version>.plugin` and the Windows gateway zip and creates the GitHub release.
4. Every gateway change you hand out gets a new version number (the Windows zip is named `opendental-gateway-windows-<version>.zip`), is pushed to its branch, and is published as a test pre-release by running the **Release** workflow on that branch, so GitHub has the same file the user has.
5. The Google Drive folder "Open Dental Claude Connector" is a copy for convenience; refresh it after a release.

## Layout

- `core/` shared client and safety checks (`odclient.js`), reports, Claude tools (`tools.js` schedule/patients/reports, `clinical-tools.js` chart notes, treatment planning, procedure status and tooth chart, `lab-tools.js` lab cases), MCP protocol.
- `extension/` Claude desktop extension; `plugin/` Claude skills; `gateway/` app API gateway; `opendental-demo/` the demo Open Dental (its own image, `ghcr.io/mullet156/opendental-demo`); `test/` tests with a small fake Open Dental (`test/fake-od.js`) and the demo.

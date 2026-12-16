# TDC Connector for Open Dental

_Open Dental × Claude, built at Toledo Dental Care (repository `opendental-claude`)._

Connect [Open Dental](https://www.opendental.com/) to Claude, and to the apps you build, through Open Dental's official API.

| Part | What it is | Who it's for |
|---|---|---|
| **Claude connector** (`opendental-<version>.mcpb`) | A Claude desktop extension. Ask Claude about the schedule, patients, chart, A/R, claims and production; optionally let it book or move appointments, write clinical notes, and enter treatment plans after you approve each change. | Dentists, office managers |
| **Claude skills** (`opendental` plugin) | Teaches Claude how a dental office works with Open Dental: day sheets, open slots, group notes, treatment planning, aging buckets, net production, recall. | Anyone using the connector |
| **App gateway** (`gateway/`) | A small web service your own apps call to read from and write to Open Dental, with a separate key and permissions for each app, built-in reports, and an audit log. Installs on a **Windows server** with one Setup, or with **Docker** (Linux, NAS, TrueNAS). See [step 4](#4-optional-install-the-app-gateway-for-your-own-apps). | Practices and developers building their own tools |
| **Demo Open Dental** (`opendental-demo` image; `npm run demo`) | One invented practice that answers like Open Dental, for building, testing and trying the suite without touching real patients. The gateway connects to it instead of a real Open Dental and its `/health` says `"opendental": "demo"`. See [opendental-demo/README.md](opendental-demo/README.md) and [docs/tdc-office.md](docs/tdc-office.md). | People building apps on the gateway; practices trying the suite |

All three share one core (`core/`), so the safety rules are the same everywhere. There are **no dependencies** to install; everything runs on plain Node.js, and Claude desktop supplies its own copy for the connector.

### Which part do I need?

| You want to… | Install | Steps |
|---|---|---|
| **Ask Claude about your office** in the Claude desktop app (schedule, patients, chart, production, A/R…) | The Claude connector and skills on each computer that runs Claude. Nothing on a server. | [1–3](#quick-start) |
| **Use Open Dental from Claude Code or your own Claude agent** (scripts, automations, the Claude Agent SDK) | The same connector, started by your agent from a copy of this repository. Nothing on a server. | [1, 2 and 3B](#3b-claude-code-or-your-own-claude-agent) |
| **Let your own programs use Open Dental** (a dashboard, reports, a website tool) | The app gateway on one office server: Windows Setup or Docker. | [4](#4-optional-install-the-app-gateway-for-your-own-apps) |
| Run Toledo Dental Care's office apps (Dashboard, Daysheet, Treatment Finder…) | The Dental Office Suite (Docker / TrueNAS), which includes the gateway. | [docs/tdc-office.md](docs/tdc-office.md) |

You only need the gateway or the suite for the last two. Claude talking to Open Dental needs neither.

> This GitHub repository is the master copy. Download releases from here; copies elsewhere may be out of date.
>
> Independent, community project. Not affiliated with or endorsed by Open Dental Software, Inc. "Open Dental" is their trademark.

---

## What you can ask Claude

- "What's on Dr. Lee's schedule tomorrow? Who's unconfirmed?"
- "Find a 60-minute opening next week in Op 3." / "Who's on the ASAP list?"
- "Pull up Jane Smith, born 1976-05-24. When is she due for recall? What's treatment-planned?"
- "A/R aging totals." / "Who owes over $500 past 90 days?" / "Outstanding claims over 30 days by carrier."
- "Month-to-date production by provider, net of adjustments and write-offs." / "Collections last week."
- "What did we do at Mr. Lee's last visit? Is the note signed?" / "Check her meds and allergies before we plan the extraction."
- With schedule changes allowed: "Move Mrs. Patel's Thursday cleaning to 2:00 in Op 2 and log that she called."
- "What's at the lab? Anything due back after its seat appointment?" / "Which lab has been slowest this year?"
- With schedule changes allowed: "Send Mrs. Lee's crown to Smile Lab, due before her seat on the 20th." / "Mark the old lab cases from completed appointments as received."
- With chart changes allowed: "Write today's group note for Jane Smith: MO composite #3, 1 carp 2% lido 1:100k, tolerated well." / "Treatment plan a crown on 30 and an MOD composite on 3, phase 1, urgent." / "Put the implant on 19 in a separate plan called Option A." / "Complete the crown on 30." / "Chart an existing PFM on 19 from another dentist." / "Mark 1, 16, 17 and 32 missing." / "K has exfoliated; change it to permanent." / "Add to her treatment notes: wants to wait until January."

## Which Open Dental API plan do I need?

Open Dental sells API access in permission tiers, per location ([pricing and permissions](https://www.opendental.com/site/apipermissions.html); prices may change). Pick the tier that covers what you want to do:

| You want to… | Open Dental permission | Lowest tier |
|---|---|---|
| Read the schedule, open slots, patients, commlogs, providers, operatories | Read All | Free (cloud: 1 request / 5 s) |
| Run reports: production, collections, A/R aging, claims, recall, treatment plans | Queries | $15/mo |
| Confirm or break appointments, add appointment notes, log calls (commlogs), recall status | Comm | $15/mo |
| Upload documents/images; simple insurance updates; setup tables | Documents, InsuranceSimple, Setup | $15/mo |
| Book or move appointments | Appointments | $30/mo |
| Write chart notes (group notes, addenda, the Treatment Notes box); enter treatment plans; complete procedures; chart existing work, referrals and conditions | ProcedureLogs and the general write permission (AllOthers) | $30/mo |
| Mark teeth missing, hidden, primary or permanent | General write permission (AllOthers) | $30/mo |
| Create and update lab cases (sent, received, checked) | General write permission (AllOthers) | $30/mo |
| Add or edit patients; post procedures; claims and insurance plans | Patients, ProcedureLogs, Insurance | $30/mo |
| Take payments; payment plans | Payments, PayPlans | $35/mo |
| Faster cloud access (1 request / 0.5 s, bigger pages) | Enterprise (special) | Contact Open Dental |

The **Claude connector** uses Read All, Queries, Comm, Appointments, ProcedureLogs and the general write permission. Reading notes and adding to notes needs Open Dental 24.2.29 or newer; charting existing (current provider), referred and condition procedures needs 25.1.14 or newer; tooth chart markings need 24.2.3 or newer; creating and updating lab cases needs 24.4.19 or newer. The **app gateway** can reach every Open Dental endpoint your key's tier allows, limited by each app's allow list.

Tell the connector and gateway which plan you're on (`read-all`, `standard` or `enterprise`) so they pace cloud requests to match. Local API and API Service requests aren't throttled, so this only matters for the cloud URL.

> **Important:** Open Dental's own user permissions and date locks **do not** restrict changes made through the API. Whatever your key's tier allows is limited only by the connector's "Allow schedule changes" and "Allow chart changes" switches and each gateway app's allow list. Keep write access narrow, especially Payments, Insurance and ProcedureLogs.

## Quick start

### 1. Get Open Dental API keys

1. Email **vendor.relations@opendental.com** for Developer Portal access (a practice can register as its own developer). You receive a **Developer Key**.
2. In the Developer Portal, create a **Customer Key** for the office with only the permissions you'll use (see the table above).
3. In Open Dental: **Setup > Advanced Setup > API**, add the Customer Key and check **Enabled**.

The API is a paid Open Dental add-on, billed per location. Open Dental's own guides:

- [API Setup](https://www.opendental.com/site/apisetup.html): getting Developer Portal access, creating and enabling keys, the public test database
- [API Permissions](https://www.opendental.com/site/apipermissions.html): what each permission allows, and pricing tiers
- [API Modes: Local, Service and Remote](https://www.opendental.com/site/apilocal.html): installing and running the API Service
- [API Specification](https://www.opendental.com/site/apispecification.html): every endpoint, for building your own apps through the gateway

### 2. Pick how to reach Open Dental

| Mode | API URL | Use when |
|---|---|---|
| **API Service** (recommended in the office) | `http://<Open Dental server IP>:30223/api/v1` | The computer running Claude or the gateway is on the office network. Fast, not throttled. |
| Cloud | `https://api.opendental.com/api/v1` | Working from outside the office. Needs the eConnector running. Open Dental throttles by plan (see above); the connector paces itself. |
| Local API | `http://localhost:30222/api/v1` | Open Dental itself is open and logged in on the same computer. |

#### Set up the API Service (in the office, one time)

Do these on the **Open Dental server** (the computer that hosts the database), logged into Open Dental as an administrator. The API Service needs eConnector version 22.2.16 or later and internet access (it checks your keys with Open Dental every few hours). Open Dental's full instructions, including the manual install for versions 22.2.41 and earlier, are on their [API Modes page](https://www.opendental.com/site/apilocal.html).

1. **Turn on the API:** **Setup > Advanced Setup > API**. Make sure your Customer Key is listed and **API Enabled** is checked.
2. **Check the API Service is running:** **Tools > Misc Tools > Service Manager** should list **OpenDentalAPIService** as Started. Open Dental normally installs it automatically once the API is enabled. If it's missing, click **Add**, name it `OpenDentalAPIService`, choose `OpenDentalAPIService.exe`, click **Install**, enter your database connection details, click **OK**, then **Start**.
3. **Allow the office network through the server's firewall.** Right-click Start, open **Terminal (Admin)** or **PowerShell (Admin)**, and run:

   ```powershell
   New-NetFirewallRule -DisplayName "Open Dental API Service" -Direction Inbound -Protocol TCP -LocalPort 30223 -Action Allow -Profile Domain,Private
   ```

   This opens port 30223 to your **office network only** (Domain and Private network profiles). Don't set up port forwarding for 30223 on your router: the API Service is plain http and must not be reachable from the internet.
4. **Find the server's address:** in the same window run `ipconfig` and note the **IPv4 Address** (for example `192.168.1.20`). Your API URL is then `http://192.168.1.20:30223/api/v1`. A fixed (reserved) address for the server keeps this from changing.

#### Test the connection from the computer running Claude

Replace `192.168.1.20` with your server's address.

**Windows** (PowerShell):

```powershell
Test-NetConnection 192.168.1.20 -Port 30223
```

You want `TcpTestSucceeded : True`.

**Mac** (Terminal):

```bash
nc -vz 192.168.1.20 30223
```

You want `succeeded`.

If the test fails: check the API Service shows Started in Service Manager, that the firewall rule exists on the server (`Get-NetFirewallRule -DisplayName "Open Dental API Service"`), that both computers are on the same office network, and that the address is right. On the server itself, `Test-NetConnection 127.0.0.1 -Port 30223` tells you whether the service is listening at all.

Once the port answers, you can also check your keys from that computer. In PowerShell (replace both keys and the address; don't save this command anywhere):

```powershell
Invoke-RestMethod -Uri "http://192.168.1.20:30223/api/v1/providers" -Headers @{ Authorization = "ODFHIR YOUR_DEVELOPER_KEY/YOUR_CUSTOMER_KEY" } | Select-Object ProvNum, Abbr
```

A list of providers means everything works. `401` means a key is wrong or the API isn't enabled; `403` means the Customer Key lacks that permission.

### 3. Install the Claude connector and skills

**3A** is for the Claude desktop app, which is what most people use. **3B** is for Claude Code and your own Claude agents.

#### 3A. Claude desktop

Download **opendental-&lt;version&gt;.mcpb** and **opendental-&lt;version&gt;.plugin** (e.g. `opendental-0.24.1.mcpb`) from the [latest release](https://github.com/MULLET156/opendental-claude/releases/latest).

1. Install the **.mcpb** file in Claude desktop on the computer you'll use, any of these ways:
   - double-click the file, or
   - drag it onto **Settings > Extensions**, or
   - **Settings > Extensions > Advanced settings > Install Extension…** and pick the file.

   (If double-clicking opens a zip tool or asks which program to use, use one of the Settings options. If you don't see Extensions, update Claude desktop.)

   Click **Install** and fill in the form: Developer Key, Customer Key, API URL, and (for the cloud URL) your API plan. Keys are stored in your system's secure storage. Leave **Allow schedule changes** and **Allow chart changes** off until you've tried it. Make sure **Open Dental** shows as enabled. To change settings later: **Settings > Extensions > Open Dental > Configure**.
   **Updates (0.24.0 and later):** the connector keeps itself up to date, so you install it once. When Claude starts it, it checks GitHub for a newer regular release (never test builds; it sends nothing about your office), downloads it, checks it against the release's checksums, test-starts it, and uses it the next time Claude desktop starts. A new version that won't start is dropped and the one before is used. "Check my Open Dental connection" shows the running version and what's waiting. Once in a while a release adds a new setting to the form; its notes then say to install the newer **.mcpb** by hand. Turn updating off with **Keep this connector up to date**; then **Tell me about new versions** only tells you about new releases. Downloads are kept in `%LOCALAPPDATA%\TDC Connector` (Windows) or `~/Library/Application Support/TDC Connector` (Mac).

   The connector is for chatting with Claude on a computer. It is **not** part of the TDC Office install: the Dashboard and its modules reach Open Dental through the gateway (below), not through this.
2. Install the **.plugin** file in Claude. If you use plugin marketplaces, you can instead add this repo as one: `MULLET156/opendental-claude`.
3. Start a new chat and ask Claude: **"Check my Open Dental connection."**

To try everything without real patient data, use the cloud URL with the public test keys on Open Dental's API setup page.

#### 3B. Claude Code or your own Claude agent

The connector is a standard MCP server, so any Claude agent can use it: Claude Code, an app built with the Claude Agent SDK, or anything else that starts MCP servers. You need **Node.js 20 or newer** and a copy of this repository. There's nothing to `npm install`.

```bash
git clone https://github.com/MULLET156/opendental-claude.git
```

**Claude Code.** Add it for all your projects; the keys stay in your own Claude settings (`~/.claude.json`), never in a project:

```bash
claude mcp add --scope user --transport stdio opendental \
  --env OD_BASE_URL=http://192.168.1.20:30223/api/v1 \
  --env OD_DEVELOPER_KEY=your-developer-key \
  --env OD_CUSTOMER_KEY=your-customer-key \
  -- node /path/to/opendental-claude/extension/server/main.js
```

Then add the skills, at the Claude Code prompt:

```
/plugin marketplace add MULLET156/opendental-claude
/plugin install opendental@opendental-claude
```

Start Claude Code and ask: **"Check my Open Dental connection."**

**Your own agent** (Claude Agent SDK or another MCP client): start the same command as a stdio MCP server, with the settings as environment variables. For example, in a `.mcp.json` or the SDK's `mcpServers` option:

```json
{
  "mcpServers": {
    "opendental": {
      "command": "node",
      "args": ["/path/to/opendental-claude/extension/server/main.js"],
      "env": {
        "OD_BASE_URL": "${OD_BASE_URL}",
        "OD_DEVELOPER_KEY": "${OD_DEVELOPER_KEY}",
        "OD_CUSTOMER_KEY": "${OD_CUSTOMER_KEY}"
      }
    }
  }
}
```

Keep the keys in the environment (as above), not in a file you share or commit.

Settings (environment variables):

| Setting | Default | What it does |
|---|---|---|
| `OD_BASE_URL` | (required) | The API Service, e.g. `http://192.168.1.20:30223/api/v1`, or the cloud `https://api.opendental.com/api/v1`. |
| `OD_DEVELOPER_KEY`, `OD_CUSTOMER_KEY` | (required) | Your Open Dental keys. |
| `OD_API_PLAN` | `standard` | Only for the cloud URL: `read-all`, `standard` or `enterprise`. Sets how fast requests may go. |
| `OD_ALLOW_WRITES` | `false` | `true` lets the agent book, move, confirm or break appointments, add commlogs and update lab cases. |
| `OD_ALLOW_CHART_CHANGES` | `false` | `true` lets it write unsigned notes, treatment plans and procedure status. Never signs. |
| `OD_MAX_ROWS` | `500` | Most rows one tool call returns. |

Leave the two `ALLOW` settings off for agents that run unattended, unless you've tested what they do on a test patient. The desktop app asks you before each change; an agent may not. Update with `git pull`: a copy run this way doesn't update itself, unlike the desktop extension.

### 4. (Optional) Install the app gateway, for your own apps

Claude's connector (step 3) is all most people need. The **app gateway** is for offices and developers who want their **own** programs (a dashboard, a report, a website tool) to use Open Dental. It runs on one office computer, holds Open Dental's keys, and gives each program its own key with only the permissions you choose. Every request is written to an audit log (counts only, no patient data).

Pick **one** place to run it:

| Option | Best for | How |
|---|---|---|
| **A. Windows server** | Most offices: put it on the Open Dental server or another always-on Windows PC | Download a zip, fill in `settings.txt`, double-click **Setup.cmd**. About 10 minutes. [Below](#option-a-windows-server) |
| **B. Docker** (Linux server, NAS, TrueNAS SCALE) | Offices with a Linux server or NAS. This is how Toledo Dental Care runs it, inside the Dental Office Suite | One Docker image, `ghcr.io/mullet156/opendental-claude`. [Run it with Docker](#run-it-with-docker) |
| **C. By hand** (any computer with Node.js 20+) | Developers | `git clone`, then `node gateway/server.js`. [docs/gateway.md](docs/gateway.md) |

All three update themselves from this repository's releases (A and B by default) and use the same settings, reports and keys.

#### Option A: Windows server

You need administrator access to the server and your Open Dental Developer and Customer Keys, with the API Service working ([step 2](#set-up-the-api-service-in-the-office-one-time)).

1. On the server, download **opendental-gateway-windows-&lt;version&gt;.zip** from the [latest release](https://github.com/MULLET156/opendental-claude/releases/latest). Right-click it → **Extract All**.
2. Open **settings.txt** from the extracted folder in Notepad and fill in:
   ```
   DEVELOPER_KEY=your developer key
   CUSTOMER_KEY=your customer key
   OPEN_DENTAL_ADDRESS=http://127.0.0.1:30223/api/v1
   APPS=my-dashboard:readonly, month-end:reports
   ALLOW_NETWORK=no
   ```
   - `APPS` lists your programs as `name:preset`. Each gets its own key. The presets:

     | Preset | May do |
     |---|---|
     | `readonly` | Read everything (patients, schedule, chart, insurance, lab cases) and run every report. Never writes. |
     | `reports` | Only the [built-in reports](docs/gateway.md#built-in-reports) (production, schedule, patients, insurance…). |
     | `numbers` | Production, collections and A/R reports only. |
     | `finder` | Patient lists and filters; can add call notes. |
     | `daysheet` | Today's schedule, x-rays, unscheduled treatment; can plan an x-ray on an upcoming appointment. |
     | `lab` | Lab cases: read, create, update. |
     | `insurance` | Coverage, plans and benefits: read and update, never delete. |
     | `voice` | Chart notes and treatment planning; never signs. |
     | `notes` | Visit notes only: the group note and added procedure notes; never plans or signs. |
   - `ALLOW_NETWORK=yes` lets other office computers reach it (it opens port 8787 in Windows Firewall for office networks only). With `no`, only programs on the server itself can.
   - Leave anything blank and Setup asks.
3. Double-click **Setup.cmd** and click **Yes** when Windows asks for administrator permission. If Windows shows "Windows protected your PC", click **More info → Run anyway**.

Setup then:
- installs into `C:\OpenDentalGateway`, with its own copy of Node.js (checked against nodejs.org's checksums);
- tests your Open Dental keys, then saves them where only administrators can read them, and blanks them out of `settings.txt`;
- **makes a key for each app.** It shows each key once and saves them in `C:\OpenDentalGateway\data\NEW-APP-KEYS.txt`. Copy each key into its program's server-side settings, then delete that file;
- starts the gateway in the background with Windows, and updates it from GitHub once a day.

Check it: open **http://127.0.0.1:8787/health** on the server.

**Later:**
- **Add or change apps:** edit `C:\OpenDentalGateway\settings.txt` (`APPS=…`; `-name` removes one) and double-click `C:\OpenDentalGateway\Setup.cmd`. Apps already set up keep their keys.
- **Logs:** `C:\OpenDentalGateway\data\logs`.
- **Remove:** see the [full guide](docs/install-gateway-windows.md), which also covers troubleshooting and a manual install.

#### Use it from your app

Send the app's key with each request:

```bash
curl -H "Authorization: Bearer odg_..." \
  "http://127.0.0.1:8787/v1/od/appointments?date=2026-11-13"
curl -H "Authorization: Bearer odg_..." \
  "http://127.0.0.1:8787/v1/reports/production_by_provider?from=2026-11-01&to=2026-11-30"
```

`/v1/od/…` passes through to Open Dental's API (only what the app's preset allows). `/v1/reports/<name>` runs a built-in report. The list, parameters and answers are in **[docs/gateway.md](docs/gateway.md)**. Use the key from your app's **server**, never from a web page. To try it without real patients, point the gateway at the [demo Open Dental](opendental-demo/README.md).

The gateway can also sync lab cases with the TDC Lab Tracker website; see [docs/lab-tracker-sync.md](docs/lab-tracker-sync.md). Most offices don't need it.

---

## Run it with Docker

The Open Dental gateway is published as a **Docker image**: **`ghcr.io/mullet156/opendental-claude`**. It's public, tagged `latest` and with each version (for example `:1.2.3`). It runs on any machine with Docker:
- a Linux server;
- a NAS (TrueNAS SCALE, Synology, Unraid and others);
- Docker Desktop on Windows or Mac, for trying it out.

> **For a practice, use the one-file install.** `tdc-office.yaml` in [installer/ in dental-office-suite](https://github.com/MULLET156/dental-office-suite/tree/main/installer) runs the gateway, the Dental Dashboard and every module together, with an on/off switch for each module in the Dashboard. The steps below run the Open Dental gateway on its own, in the same folders, so it can join the one-file install later without moving anything.

### What it needs

| | |
|---|---|
| Image | `ghcr.io/mullet156/opendental-claude:latest` |
| Network | `network_mode: host`. It listens only on `127.0.0.1:8787`. The Dashboard and modules on the same machine use it; nothing else can reach it. |
| User | `568:568`, which must own its folders |

**Folders** (`${TDC_DATA}` is the one data folder for the whole suite):

| On the host | In the container | What's in it |
|---|---|---|
| `${TDC_DATA}/gateway` | `/config` | Gateway settings, app keys, and the Open Dental keys (encrypted dataset recommended) |
| `${TDC_DATA}/module-settings` | `/module-settings` | The shared settings folder: Open Dental keys arrive from the Dashboard's setup in `gateway/inbox/`, and the gateway writes each module's key, `status.json` and `providers.json` |

**Settings** (environment variables):

| Variable | |
|---|---|
| `TZ` | Time zone, for example `America/Los_Angeles` |
| `UPDATE_HOUR` | Hour of the nightly update check (default `3`) |
| `AUTO_UPDATE` | Optional: `on` or `off`. Leave it out to let the Dental Dashboard decide |
| `OD_IMAGES_DIR` | Optional: where the Open Dental A to Z images folder is mounted **read-only** in the container, for example `/od-images`. Lets the Insurance app read a patient's scanned insurance card (that patient's own documents only, never written). See docs/truenas.md |

### With Docker Compose (any machine)

1. Pick the data folder for the suite, for example `/srv/dental-office-suite`. Create the Open Dental gateway's folders and give them to user 568:
   ```bash
   sudo mkdir -p /srv/dental-office-suite/gateway /srv/dental-office-suite/module-settings
   sudo chown -R 568:568 /srv/dental-office-suite
   ```
2. Save this as `compose.yaml`. It's the same as [`gateway/truenas/compose.yaml`](gateway/truenas/compose.yaml), with a different folder:
   ```yaml
   services:
     opendental-gateway:
       image: ghcr.io/mullet156/opendental-claude:latest
       restart: unless-stopped
       network_mode: host
       user: "568:568"
       environment:
         TZ: America/Los_Angeles
         UPDATE_HOUR: "3"
       volumes:
         - /srv/dental-office-suite/gateway:/config
         - /srv/dental-office-suite/module-settings:/module-settings
   ```
3. Start it: `docker compose up -d`.
4. Check it: `curl http://127.0.0.1:8787/health` should answer `{"ok":true,…}`. If it doesn't, `docker compose logs` shows why.
5. Enter the Open Dental keys in the Dental Dashboard's setup (**Settings → Connections**). They go only to the gateway, and `/health` then shows the Open Dental connection as ok. Without the Dashboard, see [docs/truenas.md](docs/truenas.md) for setting the keys by hand.

**Docker Desktop (Windows or Mac):** turn on host networking first (**Settings → Resources → Network → Enable host networking**), and use a folder like `C:\dental-office-suite` instead of `/srv/dental-office-suite`. This is good for trying it out. On a Windows office server, use [Option A](#option-a-windows-server) instead.

### On TrueNAS SCALE

1. **Once for the whole suite:** create a dataset named `dental-office-suite` with preset **Apps** and **Encryption: Key** (Datasets → Add Dataset). Its path is `/mnt/<pool>/dental-office-suite`.
   Then, in **System → Shell**, create this part's folders and give them to the apps user: the same `mkdir` and `chown` lines as in step 1 of the Docker Compose steps, with `/mnt/<pool>/dental-office-suite` in place of `/srv/dental-office-suite`. If you skip this, Docker creates the folders owned by the wrong user and the app can't save anything.
2. **Apps → Discover Apps → ⋮ → Install via YAML.** Name the app, then paste [`gateway/truenas/compose.yaml`](gateway/truenas/compose.yaml) with `<pool>` replaced by your pool's name. Click **Save**.
3. **Check it:** **Apps →** your app **→ Logs** shows it starting. In **System → Shell**, `curl http://127.0.0.1:8787/health` answers `{"ok":true,…}`.
4. Enter the Open Dental keys in the Dental Dashboard's setup (**Settings → Connections**). They go only to the gateway, and `/health` then shows the Open Dental connection as ok. Without the Dashboard, see [docs/truenas.md](docs/truenas.md) for setting the keys by hand.

Every step, with screenshots: **[docs/truenas.md](docs/truenas.md)**.

### Updates

Each container checks GitHub for a new release every night (`UPDATE_HOUR`, default 3 am). It checks the download, switches to it, and goes back to the last good version by itself if the new one doesn't start. In the suite, **Dashboard → Settings → Updates** can switch automatic updates off, pin a version, update now or roll back. To pin by hand, change `:latest` to a version, for example `:1.2.3`.

---

## Safety design

- **Read-only unless you say otherwise.** Claude's change tools refuse to run until "Allow schedule changes" or "Allow chart changes" is on, and they're marked so Claude asks before each one. Gateway apps can only call the Open Dental paths and methods listed for them.
- **Clinical records stay the dentist's.** Claude never signs notes or plans; it writes unsigned group notes and addenda (never overwriting earlier text, and Open Dental keeps every version). In the Chart's Treatment Notes box it adds lines; it rewrites the box only when you ask, only if nobody changed it since Claude read it, and it hands back the old text, records only the treatment the dentist decides, and never changes or removes completed procedures (they carry billing history). Completing a procedure posts its fee, and Claude says so before asking for your yes. Group notes and plan changes are checked against the named patient before anything is written.
- **No free-form SQL by default.** Reports are a fixed catalog with type-checked parameters. Custom SQL (Claude's `od_run_query`, or gateway apps with `rawSql`) must pass a read-only check, and Open Dental's own query endpoint also screens and audit-logs it.
- **SSNs never leave the connector or gateway**; they're removed at every depth. Gateway apps can remove more fields (emails, phones, addresses).
- **Keys stay put.** Open Dental keys live in your keychain (connector) or server environment (gateway), are only ever sent to the configured Open Dental URL, and redirects are never followed. Gateway app keys are stored only as hashes.
- **Audit log.** The gateway writes one line per request: app, method, path (record numbers masked), status, row count, timing. No patient data, query values or bodies.
- **Polite to Open Dental.** Cloud requests are paced and `Retry-After` is honored with a bounded retry budget.

## HIPAA

These tools move protected health information. Read **[docs/hipaa-and-security.md](docs/hipaa-and-security.md)** before using real patient data. The short version: have a BAA with every service PHI passes through (including your Claude plan), run the gateway on your office network or a host that signs a BAA, and grant each key and app only what it needs. This is not legal advice.

## Repository layout

```
core/          shared Open Dental client, safety checks, report catalog, Claude tools, MCP protocol
extension/     Claude desktop extension (manifest + entry point)
plugin/        Claude plugin: skills for schedule, patients, billing, production
gateway/       app gateway server, config, CLI, module presets
opendental-demo/  the demo Open Dental (invented practice; its own Docker image)
scripts/       build.js (packs the downloads), demo.js (npm run demo), sync-core.js (for module repos)
test/          node:test suite with a fake Open Dental server
docs/          gateway guide, TDC Office (demo Open Dental, reports, gateway mode), lab tracker sync, HIPAA and security notes
```

## Develop

```bash
npm test         # no install needed (Node 20+)
npm run build    # writes dist/opendental-<version>.mcpb, dist/opendental-<version>.plugin and the Windows gateway zip
npm run demo     # the demo Open Dental + the gateway on http://127.0.0.1:8787 (or double-click start-demo.cmd)
```

Contributions welcome; see [CONTRIBUTING.md](CONTRIBUTING.md). Please report security issues privately as described in [SECURITY.md](SECURITY.md).

## Status

Version 0.11.0. Built from Open Dental's published API documentation and tested against a simulated Open Dental server; first runs against real offices are underway. Please open an issue if an endpoint behaves differently on your version of Open Dental. Known items to confirm:

- Request field names for appointment **Break** (`sendToUnscheduledList`) and **Confirm** (`confirmVal`).
- Report totals vs. Open Dental's built-in Daily P&I and Aging reports (write-off dating follows your Report Setup).

Known Open Dental API behaviors (found in live testing):

- Updating a procedure only accepts priority and diagnosis as definition numbers; text names are silently ignored on updates. The connector resolves names itself and reads every change back.
- Breaking an appointment adds Open Dental's automatic commlog. The broken-appointment procedure (D9986/D9987) is added only with `break_type` and the office's Appts Preferences set; the broken-appointment adjustment is never posted by the API.
- Open Dental's open-slot search ignores blockouts; the connector removes or trims slots that overlap them.
- After a reschedule, the arrived/seated/dismissed placeholder times keep the old date (cosmetic).
- Open Dental's query filter rejects some SQL functions, such as `REPEAT()`.

**Every change is read back.** After each write the connector re-reads the record from Open Dental and reports an error if the change didn't take, instead of reporting success.

**Treatment priorities:** a procedure's own priority (shown in the Chart) and its plan-item priority (orders the treatment plan) are kept in sync by default.

## Credits

Thanks to [sanjibani/open-dental-mcp](https://github.com/sanjibani/open-dental-mcp) and [MaxilloCA/open-dental-mcp](https://github.com/MaxilloCA/open-dental-mcp), whose Python MCP servers for Open Dental informed several safety checks here (no redirects, strict record IDs, bounded retries, sanitized errors).

## License

Copyright © 2026 Ryan A. Millet. **All rights reserved.** The code is public so it can be read, but it may not be copied, changed, sold or used without written permission. See [LICENSE](LICENSE).

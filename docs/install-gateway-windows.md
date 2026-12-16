# Install the gateway on a Windows server

This installs the Open Dental **app gateway** on the Open Dental server (or another office computer that's always on) and runs it in the background at startup. Your own programs (dashboards, reports, website tools) then use Open Dental through it. Each one gets its own key with only the permissions you choose, Open Dental's keys never leave the server, and every request is logged (counts only, no patient data).

(Claude's connector doesn't need the gateway: install it on each computer that runs Claude, as in the [README](../README.md#3-install-the-claude-connector-and-skills). Prefer Docker, a NAS or TrueNAS? See [Run it with Docker](../README.md#run-it-with-docker).)

You need:

- Administrator access to the server (Windows 10 or 11, or Windows Server 2016 or later, 64-bit).
- Your Open Dental **Developer Key** and **Customer Key**, with the API Service working (see the [README](../README.md#set-up-the-api-service-in-the-office-one-time)).
- Internet access on the server during Setup (it downloads Node.js from nodejs.org), and afterwards for the daily update check (github.com).

## Easy way: Setup (about 10 minutes)

1. Download **opendental-gateway-windows-&lt;version&gt;.zip** from the [latest release](https://github.com/MULLET156/opendental-claude/releases/latest) onto the server. Setup shows the version it installs.
2. Right-click it → **Extract All**.
3. **Fill in `settings.txt`** (optional, but then Setup asks almost nothing). Open it in Notepad from the extracted folder, paste your values after the `=` signs and save:

   ```
   DEVELOPER_KEY=your developer key
   CUSTOMER_KEY=your customer key
   OPEN_DENTAL_ADDRESS=http://127.0.0.1:30223/api/v1
   APPS=my-dashboard:readonly, month-end:reports
   ALLOW_NETWORK=no
   ```

   - **`APPS`**: one entry per program, as `name:preset`. Setup makes a key for each. The presets are explained in the file and in the [README](../README.md#option-a-windows-server):
     - `readonly` (read everything, run every report, never write)
     - `reports`, `numbers`, `finder`, `daysheet`, `lab`, `insurance`, `voice`, `notes`
   - **`ALLOW_NETWORK`**:
     - `no`: only programs on this server can reach the gateway, at `http://127.0.0.1:8787`.
     - `yes`: other office computers can reach it at `http://<server name>:8787`. Setup opens port 8787 in Windows Firewall for office (domain and private) networks only. Never port-forward it on your router.
   - Every setting is explained in the file. Leave something blank and Setup asks for it.
   - Once your Open Dental keys are saved securely, Setup **blanks them out of `settings.txt`**, so they don't sit in a text file.
4. In the extracted folder, double-click **Setup.cmd**.
   - If Windows shows **"Windows protected your PC"**, click **More info → Run anyway** (the script isn't code-signed).
   - Click **Yes** when Windows asks for administrator permission.
5. Setup tests the Open Dental keys and makes your app keys.
   - **Each new app key is shown once** and saved in `C:\OpenDentalGateway\data\NEW-APP-KEYS.txt`, which only administrators can read. Put each key in its program's **server-side** settings (never in a web page), then delete that file.
6. Setup starts the gateway and sets it to start with Windows. Check it: open **http://127.0.0.1:8787/health** on the server. It shows `"ok": true` and the version.

Without `settings.txt`, Setup asks each question instead:
- the API address;
- a small window for each Open Dental key (paste with Ctrl+V or right-click → Paste; tick **Show** to check it);
- your apps (a name, then a preset from a numbered list);
- whether office computers may reach it.

### Use it from a program

```
GET http://127.0.0.1:8787/v1/reports/production_by_provider?from=2026-11-01&to=2026-11-30
Authorization: Bearer odg_...
```

- **`/v1/reports/<name>`** runs a built-in report.
- **`/v1/od/<path>`** passes through to Open Dental's API, within the app's preset.
- **`/health`** needs no key.

The [gateway guide](gateway.md) lists the reports, parameters and answers.

### The lab tracker sync (only for the TDC Lab Tracker)

`LAB_SYNC=no` in `settings.txt` leaves it off, which is right for most offices. Offices using the TDC Lab Tracker website set `LAB_SYNC=yes` and fill in the lab settings below it. Setup then:
- lists your labs;
- makes the shared secret: it shows a line like `define('OD_SYNC_SECRET', '…');` and copies it to the clipboard for the tracker's `config.php`;
- previews what would be sent, then sends once to check.

See [lab-tracker-sync.md](lab-tracker-sync.md).

What Setup does:

- Installs into `C:\OpenDentalGateway`:
  - the gateway in `app`;
  - its own copy of Node.js in `node` (downloaded from nodejs.org and checked against the published checksums; nothing else on the computer changes);
  - your settings and logs in `data`.
- Saves the Open Dental keys in `data\.env`, readable only by administrators. App keys are stored only as fingerprints (hashes) in `data\gateway.config.json`; the keys themselves are shown once.
- Creates the **Open Dental Gateway** task in Task Scheduler (runs at startup as SYSTEM, restarts if it stops). With `ALLOW_NETWORK=yes`, also the **Open Dental Gateway** firewall rule.
- **Keeps it up to date by itself:**
  - Once a day at 3 am, it checks GitHub for a newer **regular release** (never test builds).
  - It downloads it into `data\code\<version>`, checks it against the release's published checksums and your settings, switches over, and makes sure it answers within a minute.
  - Each app's permissions follow its preset, so new reports reach your apps with updates.
  - If anything fails, it goes back to the version that worked and never tries that one again. The log says what happened.
  - To turn it off, set `AUTO_UPDATE=no` in `settings.txt` and run Setup again; `UPDATE_HOUR` changes the hour.

Later:

- **Change settings, add or remove apps:** edit `C:\OpenDentalGateway\settings.txt` (Setup keeps a copy there, without the keys) and double-click `C:\OpenDentalGateway\Setup.cmd`. Blank key lines mean "keep the saved keys".
  - In `APPS`, a name already set up keeps its key (change its preset by changing the part after `:`).
  - A new name gets a new key.
  - `-name` removes that app and its key.
  - Lost a key? Remove the app (`-name`), run Setup, then add it back for a new key.
- **Update:** nothing to do from 0.15.0 on. To replace an older gateway (or update by hand), see [Replace the gateway already on the server](#replace-the-gateway-already-on-the-server).
- **Logs:** `C:\OpenDentalGateway\data\logs\gateway.log`, plus `audit-<date>.jsonl` (counts only, no patient data).
- **Remove:** in an admin PowerShell, `powershell -ExecutionPolicy Bypass -File C:\OpenDentalGateway\app\gateway\windows\setup.ps1 -Uninstall`. It removes the startup task and the firewall rule, and asks before deleting `C:\OpenDentalGateway`.

### Advanced settings

Setup covers what most offices need. These settings go in `C:\OpenDentalGateway\data\.env`, one `NAME=value` per line; edit it as administrator. After a change, run `C:\OpenDentalGateway\Setup.cmd` (it keeps them) or restart the **Open Dental Gateway** task.

| Setting | Default | What it does |
|---|---|---|
| `OD_TIMEOUT_MS` | `25000` | How long one Open Dental request may take before the gateway gives up and frees its slot. |
| `OD_CONCURRENCY` | `4` | How many Open Dental requests may run at once (1–8). Lower it if Open Dental is slow during clinic hours. |
| `OD_MIN_INTERVAL_MS` | `0` on the office network | Minimum time between requests; set by the plan for the cloud address. |
| `OD_API_PLAN` | `standard` | Only for the cloud address: `read-all`, `standard` or `enterprise`. |
| `GATEWAY_PORT` | `8787` | The port the gateway listens on. If you change it with `ALLOW_NETWORK=yes`, run Setup again so the firewall rule follows. |
| `GATEWAY_HOST` | from `ALLOW_NETWORK` | `127.0.0.1` (this server only) or `0.0.0.0` (office network). Prefer `ALLOW_NETWORK` in `settings.txt`. |
| `AUTO_UPDATE`, `UPDATE_HOUR` | `on`, `3` | Set these with `settings.txt` instead. |
| `OD_IMAGES_DIR` | off | The A to Z images folder (for example `\\OPENDENTAL\OpenDentImages`). Lets the Insurance app read a patient's scanned insurance card (read-only, that patient's own documents only). Set it with `IMAGES_FOLDER` in `settings.txt`. The Windows account that runs the gateway (SYSTEM) needs read access to the share; on the Open Dental server itself a local folder path is simplest. |

### Replace the gateway already on the server

Do this once, to move an older gateway (0.14.x or earlier) to one that updates itself. It takes about 5 minutes; the lab sync pauses only while Setup runs.

1. On the Open Dental server, download `opendental-gateway-windows-<version>.zip` from the [latest release](https://github.com/MULLET156/opendental-claude/releases/latest).
2. Right-click it → **Extract All**.
3. In the extracted folder, double-click **Setup.cmd** and click **Yes** when Windows asks.
4. Answer **Y** to "Keep all current settings". Setup stops the old gateway, replaces it, and keeps your keys, lab sync settings and logs (they're in `C:\OpenDentalGateway\data`).
5. At the end it should say **Automatic updates: on** and **The gateway is running**.

Check it: open **http://127.0.0.1:8787/health** in a browser on the server. It shows the new `"version"`. The log (`C:\OpenDentalGateway\data\logs\gateway.log`) shows `[runner …] starting gateway v…`, then the lab sync starting.

You can delete the downloaded zip and extracted folder afterwards.

If something goes wrong, Setup says what and stops without changing anything in Open Dental; fix it and run Setup again. The [troubleshooting table](#troubleshooting) explains the common messages.

## Manual install

Use this if you'd rather install with Git, for example to follow the repository directly. Allow about 30 minutes, and run every command in **PowerShell as administrator** (right-click Start → **Terminal (Admin)**).

### 1. Install Node.js and Git

```powershell
winget install OpenJS.NodeJS.LTS
winget install Git.Git
```

Close the window and open a new **Terminal (Admin)** so the new programs are found, then check:

```powershell
node -v
git --version
```

`node -v` must show **v20** or newer. (Without winget: install the LTS version from [nodejs.org](https://nodejs.org) and Git from [git-scm.com](https://git-scm.com).)

### 2. Download the gateway

```powershell
git clone https://github.com/MULLET156/opendental-claude.git C:\OpenDentalGateway
cd C:\OpenDentalGateway
mkdir logs
Copy-Item gateway\gateway.config.example.json gateway.config.json
Copy-Item gateway\.env.example .env
```

The gateway has no other dependencies; there is no `npm install` step.

### 3. Add the Open Dental keys

```powershell
notepad .env
```

Fill in your keys and the API address, then save:

```
OD_DEVELOPER_KEY=your developer key
OD_CUSTOMER_KEY=your customer key
OD_BASE_URL=http://127.0.0.1:30223/api/v1
```

Use `127.0.0.1` when the gateway runs on the Open Dental server itself; otherwise use the server's address, e.g. `http://192.168.1.20:30223/api/v1`.

Then let only administrators read the file:

```powershell
icacls .env /inheritance:r /grant:r "Administrators:F" "SYSTEM:F"
```

Never email `.env`, paste it into a chat, or commit it to GitHub.

### 4. (Only for the TDC Lab Tracker) Connect the lab tracker

Skip to step 7 if you don't use the TDC Lab Tracker website.

1. **Make the shared secret:**

   ```powershell
   node gateway\cli.js new-secret
   ```

2. **Put it in the gateway.** `notepad .env` and fill in the last line:

   ```
   LAB_SYNC_SECRET=the 64-character secret
   ```

3. **Put the same secret in the tracker.** On your web host, open the tracker's `config.php` (Hostinger: **Websites → Manage → File Manager**, in the tracker's folder) and add:

   ```php
   define('OD_SYNC_SECRET', 'the same 64-character secret');
   ```

   The tracker must include `od-sync.php` (from the TDC Lab Tracker repository).

4. **Find your in-house lab's number.** Ask Claude "list our labs", or in Open Dental look under **Lists → Laboratories**. Note the number of your own lab (for example `1`).

5. **Edit the settings:**

   ```powershell
   notepad gateway.config.json
   ```

   - Change `"apps": [ … ]` to `"apps": []` (the examples have placeholder keys; add real apps later in step 7).
   - In `"labSync"`, set:

     ```json
     "labSync": {
       "enabled": true,
       "trackerUrl": "https://your-tracker-address/od-sync.php",
       "syncFrom": "2026-11-16",
       "inHouseLabs": [1],
       "intervalMinutes": 5,
       "keepDays": 30,
       "patientFormat": "initial-last",
       "readyNote": "Lab case ready to deliver"
     }
     ```

     `syncFrom` is the first day whose new lab cases should go to the tracker; use the day you turn it on. All settings are explained in [lab-tracker-sync.md](lab-tracker-sync.md#set-up).

### 5. Test it

```powershell
node gateway\cli.js check
node gateway\cli.js lab-sync --dry-run
node gateway\cli.js lab-sync
```

- `check` should say `Config OK`.
- `--dry-run` reads Open Dental and sends **nothing**. It shows how many cases would be sent and a sample, so you can confirm the patient shows as "J. Smith" and nothing else is included. `cases: 0` is normal if no lab cases were created since `syncFrom`.
- The last command does one real round. Open the tracker: cases created since `syncFrom` should appear, tagged **OD**.

If something fails, see [Troubleshooting](#troubleshooting).

### 6. Run it at startup

This creates a scheduled task that starts the gateway when the server boots, runs it without anyone logged in, and restarts it if it stops:

```powershell
$action   = New-ScheduledTaskAction -Execute "cmd.exe" -Argument '/c node gateway\server.js gateway.config.json >> logs\gateway.log 2>&1' -WorkingDirectory "C:\OpenDentalGateway"
$trigger  = New-ScheduledTaskTrigger -AtStartup
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable
Register-ScheduledTask -TaskName "Open Dental Gateway" -Action $action -Trigger $trigger -Settings $settings -User "SYSTEM" -RunLevel Highest
Start-ScheduledTask -TaskName "Open Dental Gateway"
```

Check it started:

```powershell
Get-ScheduledTask -TaskName "Open Dental Gateway" | Select-Object State
Get-Content logs\gateway.log -Tail 10
```

`State` should be **Running**, and the log should show `Lab tracker sync: every 5 min to …`. Each sync round is also recorded in `logs\audit-<date>.jsonl` (app `lab-sync`; counts only, no patient data).

To stop, start or remove it:

```powershell
Stop-ScheduledTask  -TaskName "Open Dental Gateway"
Start-ScheduledTask -TaskName "Open Dental Gateway"
Unregister-ScheduledTask -TaskName "Open Dental Gateway"
```

After changing `.env` or `gateway.config.json`, stop and start the task.

### 7. Add your apps

The gateway listens on `127.0.0.1:8787`, so only programs on the server can call it. For each app, pick a preset (`readonly`, `reports`, `numbers`, `finder`, `daysheet`, `lab`, `insurance`, `voice`, `notes`; see the [README](../README.md#option-a-windows-server)):

```powershell
node gateway\cli.js new-key "app-name" --preset readonly
```

It prints the app key once (store it in that app's server-side settings) and an entry to paste into `"apps"` in `gateway.config.json`. To let other office computers reach the gateway, set `"listen": { "host": "0.0.0.0", "port": 8787 }` and allow the office network through the firewall:

```powershell
New-NetFirewallRule -DisplayName "Open Dental Gateway" -Direction Inbound -Protocol TCP -LocalPort 8787 -Action Allow -Profile Domain,Private
```

Don't port-forward 8787 on your router. See [gateway.md](gateway.md) for permissions, reports and the API.

The lab sync needs **no** open ports: the gateway only makes outgoing HTTPS requests to the tracker.

### Updating a manual install

```powershell
cd C:\OpenDentalGateway
Stop-ScheduledTask -TaskName "Open Dental Gateway"
git pull
node gateway\cli.js check
Start-ScheduledTask -TaskName "Open Dental Gateway"
```

Your `.env`, `gateway.config.json` and `logs` are not touched by updates. (A manual install doesn't update itself. To have it do that, run the task with `node gateway\runner.js .` instead of `node gateway\server.js gateway.config.json`, from the folder with `gateway.config.json` and `.env`.)

## Troubleshooting

| Message | Fix |
|---|---|
| `'node' is not recognized` | Open a new Terminal window after installing Node.js. |
| `Set OD_DEVELOPER_KEY and OD_CUSTOMER_KEY` | `.env` must be in `C:\OpenDentalGateway`, next to `gateway.config.json`. |
| `Open Dental … 401` | A key is wrong, or the Customer Key isn't enabled in **Setup → Advanced Setup → API**. |
| `Open Dental … 403` | The Customer Key lacks a permission: the sync needs Queries and write access to lab cases and appointments. |
| Can't connect to Open Dental | The API Service isn't running: **Tools → Misc Tools → Service Manager**. |
| `LAB_SYNC_SECRET` must be at least 32 characters | The secret line in `.env` is empty or cut off. |
| `401 bad_signature` | The secret in `.env` and `config.php` don't match exactly. |
| `401 stale` | The server's clock is more than 5 minutes off: **Settings → Time & language → Sync now**. |
| `503 not_configured` | `OD_SYNC_SECRET` isn't in the tracker's `config.php`. |
| `404` from the tracker | `trackerUrl` is wrong, or `od-sync.php` isn't on the web host. |
| Your app gets `401` from the gateway | The app key is wrong or was removed. Remove the app (`-name` in `APPS`), run Setup, add it back for a new key. |
| Your app gets `403 forbidden` | Its preset doesn't allow that path or report. Pick another preset in `APPS` (e.g. `readonly`) and run Setup again. |
| Office computers can't reach `http://<server>:8787` | Set `ALLOW_NETWORK=yes` and run Setup again; check the network is **Private** or **Domain** in Windows, not Public. |
| Task shows **Ready**, not Running | Look at `logs\gateway.log` for the error, fix it, then `Start-ScheduledTask`. |

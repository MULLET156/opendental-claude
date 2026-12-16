# Gateway on TrueNAS SCALE (the office server)

> **Installing the whole suite?** Use the one-file install in [installer/ in dental-office-suite](https://github.com/MULLET156/dental-office-suite/tree/main/installer) (`INSTALL.md`): it sets up the gateway, the Dental Dashboard and every module with the same folders as below. This page is for the gateway on its own, and it works on any Docker host ([below](#on-another-docker-host)), not only TrueNAS.

The TDC Office apps run **inside the office**, on the TrueNAS box (Ryan, 2026-11-27): the Dental Dashboard, the modules (Daysheet, Treatment Finder, Voice Charting, Practice Numbers) and this gateway, which is their only way to Open Dental. It updates itself from GitHub releases.

```
Office browsers ──► Dashboard (TrueNAS :3443) ◄── Tailscale (from home: the Dashboard's port only)
                        │ 127.0.0.1 only
                   modules :3101–3107
                        │ 127.0.0.1:8787 (only inside the NAS)
                   gateway (this app)
                        │ office network, port 30223
              Open Dental PC: API Service
```

- This is the **live stage** of the plan (CONTRACT.md §1): patients are shown in full, so **nothing leaves the office** and nothing outside the NAS can reach the gateway. It listens only on the NAS itself (`127.0.0.1`).
- Every request needs that module's key, and each key can only do what its module needs. `/health` says `"opendental": "real"` (or `"demo"` when the Dashboard chose the demo Open Dental); the modules run without `TDC_DEMO_ONLY`.
- **Never make the gateway reachable from outside.** Outside use goes only to the Dashboard, through Tailscale ([below](#using-it-from-outside-the-office)). Never point a tunnel, a Tailscale rule or a router port at the gateway (8787) or a module port.
- The **lab tracker sync** is retired at TDC. The Lab module in the suite reads and writes Open Dental through this gateway ([lab-tracker-sync.md](lab-tracker-sync.md#moving-to-the-lab-module-tdc)).

You need:
- TrueNAS SCALE **24.10 (Electric Eel) or newer**, which has Docker apps with "Install via YAML".
- The Open Dental API Service address and keys (the same ones the Claude connector uses).

## 1. A folder for the gateway (encrypted)

The gateway's folder holds the Open Dental keys, the app keys and logs, and the office apps that join it later keep staff logins, drafts and notes. Put it on an **encrypted dataset**, so the data can't be read from a disk or a NAS that leaves the building (stolen, failed, or sent for warranty). Under HIPAA, losing properly encrypted data generally isn't a reportable breach. This isn't legal advice.

If your pool or a parent dataset already shows a **lock icon** in **Datasets**, it's encrypted and anything you create inside it is too. Skip to the second part.

**Make an encrypted parent once** (in TrueNAS: **Datasets** → your pool → **Add Dataset**):
- Name: `dental-office-suite` (the one-file install uses it as its data folder, `TDC_DATA`)
- Dataset Preset: **Apps**
- Under **Encryption**, untick **Inherit**, tick **Encryption**, keep **Encryption Type: Key** and the default **AES-256-GCM**, tick **Generate Key**, and **Save**.
- Then click the new dataset → **Encryption** (or ⋮) → **Export Key** and keep the file somewhere safe that isn't on the NAS (a password manager, or a USB stick in the office safe). **Without the key, the data can't be recovered.**

Why **Key** rather than **Passphrase**: with a key, the NAS unlocks the dataset by itself when it starts, so the gateway, lab sync and apps come back after a power cut. A passphrase protects even a stolen NAS, but nothing starts after a reboot until someone types it in.

**Then two datasets inside it** (click `dental-office-suite` → **Add Dataset**, preset **Apps**, each encrypted because its parent is):
- `gateway`: the gateway's own settings and keys (its `/config`).
- `module-settings`: the folder the gateway shares with the Dental Dashboard and the modules (CONTRACT §10). Make it now even if you only run the gateway; it's empty until the Dashboard is installed.

These are the folders the one-file install uses too, so nothing moves later. Below, **`<pool>`** is your pool's name (like `TDCPOOL`): the paths are `/mnt/<pool>/dental-office-suite/gateway` and `/mnt/<pool>/dental-office-suite/module-settings`.

Encryption protects data at rest. While the NAS is running, the apps see it normally, so keys, passwords and a locked room still matter.

## 2. Make the settings

Open **System → Shell** and run (one line, with your path):

```sh
sudo docker run --rm --user 568:568 -v /mnt/<pool>/dental-office-suite/gateway:/config ghcr.io/mullet156/opendental-claude:latest node gateway/cli.js init /config --stage live
```

This writes three files in the folder:
- `gateway.config.json`: live stage, listening only on the NAS, a key for each module (daysheet, finder, voice, numbers) with only the permissions that module needs.
- `.env`: the Open Dental settings for you to fill in.
- `module-keys.txt`: the module keys, for step 5. Only the owner can read it.

Then fill in the Open Dental settings:

```sh
sudo nano /mnt/<pool>/dental-office-suite/gateway/.env
```

```
OD_BASE_URL=http://<Open Dental PC address>:30223/api/v1
OD_DEVELOPER_KEY=<developer key>
OD_CUSTOMER_KEY=<customer key>
```

Save with **Ctrl+O, Enter**, then exit with **Ctrl+X**.

On the **Open Dental PC**, allow only the NAS to reach the API Service. In **Terminal (Admin)**, with your NAS's address:

```powershell
New-NetFirewallRule -DisplayName "Open Dental API from TrueNAS" -Direction Inbound -Protocol TCP -LocalPort 30223 -RemoteAddress <NAS address> -Action Allow
```

## 3. Install the gateway app

In TrueNAS: **Apps → Discover Apps → ⋮ (top right) → Install via YAML**. Name it `opendental-gateway`, and paste [`gateway/truenas/compose.yaml`](../gateway/truenas/compose.yaml) with `<pool>` changed to your pool's name in the two `volumes` lines:

```yaml
services:
  opendental-gateway:
    image: ghcr.io/mullet156/opendental-claude:latest
    restart: unless-stopped
    network_mode: host
    user: "568:568"
    environment:
      TZ: America/Los_Angeles
      AUTO_UPDATE: "on"
      UPDATE_HOUR: "3"
    volumes:
      - /mnt/<pool>/dental-office-suite/gateway:/config
      - /mnt/<pool>/dental-office-suite/module-settings:/module-settings
```

`AUTO_UPDATE: "on"` keeps updates on whatever the Dashboard says. Leave that line out once the Dashboard is installed, so its **Updates** page decides.

Click **Save**. When the app shows **Running**, open its logs. You should see `starting gateway v…` and `listening on http://127.0.0.1:8787`.

If TrueNAS says it can't download the image, the package on GitHub isn't public yet: **github.com/MULLET156?tab=packages → opendental-claude → Package settings → Change visibility → Public**.

## 4. Check it

In **System → Shell**:

```sh
curl http://127.0.0.1:8787/health
```

You should see `"stage":"live"` and `"fake":false`. Then check it reaches Open Dental, with the numbers key from `module-keys.txt` (it only reads totals):

```sh
curl -H "Authorization: Bearer <numbers key>" "http://127.0.0.1:8787/v1/reports/ar_aging_totals"
```

## 5. Give each module its settings

**With the Dental Dashboard** (the `module-settings` folder mounted): nothing to copy. When you switch a module on in **Settings → Modules**, the gateway makes its key within a few seconds and writes it to `module-settings/<module>/module.env`, where the module reads it. Switching a module off makes its key stop working. A key made by `init` (below) for a module the Dashboard switches on is replaced by a new one. The keys never appear in a log.

**Without the Dashboard** (modules set up by hand):

```sh
sudo cat /mnt/<pool>/dental-office-suite/gateway/module-keys.txt
```

Each module app on TrueNAS gets:

| Name | Value |
|---|---|
| `GATEWAY_URL` | `http://127.0.0.1:8787` |
| `GATEWAY_KEY` | that module's key from `module-keys.txt` |

Modules must use the NAS's host network to reach `127.0.0.1:8787`. Keep `module-keys.txt` until every module is set up, then delete it:

```sh
sudo rm /mnt/<pool>/dental-office-suite/gateway/module-keys.txt
```

To replace a key later (for example if one leaks), run the command in step 2 again with `--force` at the end. That makes new keys for every module, so update all the modules.

## Optional: scanned insurance cards from Open Dental Imaging

The Insurance app can read a patient's scanned insurance card from Open Dental's Imaging (opendental-claude#147). Open Dental's API can list documents but can't hand over the file, so the gateway reads it from the A to Z images folder, **read-only**, and only the named patient's own documents. The folder is the one in Open Dental **Setup → Data Paths** (at TDC `\\OPENDENTAL\OpenDentImages`).

1. On the Open Dental server, make a Windows user just for this (for example `odimages-read`) and give it **Read** on the `OpenDentImages` share (share and folder permissions). Nothing more.
2. Mount the share read-only into the gateway container, and tell the gateway where. In the app's YAML:

   ```yaml
   services:
     gateway:
       environment:
         OD_IMAGES_DIR: /od-images
       volumes:
         - od-images:/od-images:ro
   volumes:
     od-images:
       driver: local
       driver_opts:
         type: cifs
         device: "//OPENDENTAL/OpenDentImages"
         o: "ro,username=odimages-read,password=<typed in TrueNAS, never shared>,vers=3.0,uid=568,gid=568,file_mode=0440,dir_mode=0550"
   ```

   Type the password into the YAML in TrueNAS yourself. Don't put it in an issue, chat or file.
3. Redeploy the app. Check: Insurance → a patient with a scanned card → **From Imaging** shows the card. Without `OD_IMAGES_DIR`, the list still works and opening a file answers "the images folder isn't set".

## Using it from outside the office

TDC uses **Tailscale** (Ryan, 2026-12-08; `plan/CONTRACT.md` §1 in dental-office-suite). The setup steps are in the suite's `installer/`; this is what matters for the gateway:

- **Tailscale is end-to-end encrypted;** Tailscale can't read the traffic. It replaced the planned Cloudflare Tunnel, because Cloudflare signs a BAA only on Enterprise plans and a Tunnel decrypts traffic on its servers.
- **It runs as its own TrueNAS app** (`tailscale`, host network) with **no subnet route** (Ryan, 2026-12-11). Home networks often use the same `192.168.1.x` range as the office, so the server is reached on its own Tailscale address (`100.x`) instead.
- **Tailscale's access rules allow only that address and port 3443, the Dashboard.** Never add the gateway (8787), a module port, Open Dental (30223) or another office machine. The gateway listens only on `127.0.0.1`, so a wrong rule still can't reach it, but keep the rule narrow anyway.
- **From home,** a device signed in to the practice's Tailscale account opens `https://remote.toledodentalcare.app:3443` (the Tailscale address, same certificate as the office name), then the Dashboard's own login. In the office it stays `https://office.toledodentalcare.app:3443`.
- **Nothing opens on the router,** and nothing is published on the internet.

## Settings from the Dental Dashboard

In the one-file install (`tdc-office.yaml` from the suite's `installer/`), nobody edits `.env`: every key is entered in the Dashboard (`plan/CONTRACT.md` §8 and §10). The gateway's side, from 0.18.0:

- **Open Dental keys:** the Dashboard's **Settings → Connections** writes them to `/module-settings/gateway/inbox/opendental.env`. Within a few seconds the gateway moves them into its own `/config/.env`, which the Dashboard can't read, deletes the file and restarts with them. The Dashboard keeps no copy. The same file can also carry the Open Dental address (`OD_BASE_URL`).
- **Before the keys are entered** the gateway still runs: `/health` answers, and every Open Dental call says "Open Dental keys aren't set yet" (503).
- **Status:** the gateway writes `/module-settings/gateway/status.json` (`"opendental": "ok"`, `"wrong-key"`, `"unreachable"` or `"not-set"`, with when it was tested and when the keys were set). It never holds key values or patient data. **Test connection** in the Dashboard writes `inbox/test-now`; the gateway answers within a few seconds. The test only reads the provider list.
- **Updates:** the Dashboard's **Updates** page writes `/module-settings/gateway/update.json` (auto-update switch, a version to pin, **Update now**, **Roll back**). The gateway writes `/module-settings/gateway/version.json` (what's running, the previous version, the last check and its result).
  - `AUTO_UPDATE` in the YAML wins over the Dashboard's switch, so leave it out of the YAML if the Dashboard should decide.
  - **Roll back** goes to the previous version and won't reinstall the one it left; a later release still installs.
  - A pinned version can be older than the image's own.

- **Provider list:** at start and once an hour, the gateway writes `/module-settings/gateway/providers.json` (number, abbreviation, name, Open Dental colour, hidden, hygienist) for the Dashboard's **Settings → Providers**. Staff only; never patients, and never the SSN or birthdate Open Dental keeps for providers.
- **Module keys:** switching a module on in **Settings → Modules** makes its key (in `module-settings/<id>/module.env`); switching it off makes the key stop working (0.20.0).
- **Settings backup** (0.21.0): **Settings → Backup** asks the gateway for its own encrypted part (its config and the Open Dental address and keys, and the lab sync secret), so the Dashboard never reads `/config`. **Restore from a backup** in the setup wizard gives it back. A backup from another stage is refused, and every module that's on gets a new key. The plan is in TDC-Office-Plan #77 (BACKUP.md in TDC-Office-Installer).

For this, the gateway's container needs the shared folder mounted at `/module-settings` (`${TDC_DATA}/module-settings`, read-write; the gateway runs as user 568 and must be able to delete files in `inbox`). Without `/module-settings`, as in the install above, none of this is active and `.env` is used as before.

**An install from before 0.18.0** (like the one above) gets this only from a newer **image**: the nightly self-update updates the gateway, but the part that watches the Dashboard's files is in the image. In TrueNAS, click **Update** on the app if it's offered. Otherwise, in the Shell, run `sudo docker pull ghcr.io/mullet156/opendental-claude:latest`, then stop and start the app.

## Moving an existing gateway into `dental-office-suite/gateway`

A gateway installed before these folders were set (like TDC's first one, in `APPS/opendental-gateway`) moves in about 10 minutes; the lab sync pauses while the app is stopped. This also puts it on an encrypted dataset: TrueNAS can't switch encryption on for a dataset that already exists, so the copy goes into a new one.

1. Make the encrypted `dental-office-suite` dataset with `gateway` and `module-settings` inside it (step 1), and export the key.
2. **Apps** → `opendental-gateway` → **Stop**.
3. In **System → Shell**, with your two paths:

   ```sh
   sudo cp -a /mnt/OLD/PATH/opendental-gateway/. /mnt/<pool>/dental-office-suite/gateway/
   ```

   `-a` keeps the owner (568) and the private file permissions.
4. **Apps** → `opendental-gateway` → **Edit**: change the `volumes` line to `/mnt/<pool>/dental-office-suite/gateway:/config`, add `- /mnt/<pool>/dental-office-suite/module-settings:/module-settings` under it, **Save**, and start it. The log shows `starting gateway v…` and the lab sync line.
5. Once it's been running fine for a day, delete the old dataset (**Datasets** → the old one → **Delete**).

## On another Docker host

The same image runs on any Linux machine with Docker (or Docker Desktop on Windows or a Mac) on the office network:

```sh
mkdir -p /srv/dental-office-suite/gateway /srv/dental-office-suite/module-settings
sudo chown -R 568:568 /srv/dental-office-suite
docker run --rm --user 568:568 -v /srv/dental-office-suite/gateway:/config ghcr.io/mullet156/opendental-claude:latest node gateway/cli.js init /config --stage live
docker run -d --name opendental-gateway --network host --restart unless-stopped \
  -v /srv/dental-office-suite/gateway:/config -v /srv/dental-office-suite/module-settings:/module-settings ghcr.io/mullet156/opendental-claude:latest
```

Then fill in `/srv/dental-office-suite/gateway/.env` (step 2), or enter the keys in the Dental Dashboard. Use a folder on an encrypted disk. `--network host` keeps the gateway on the machine itself (`127.0.0.1:8787`); Docker Desktop on Windows and Mac needs host networking turned on in its settings. With the one-file install, `tdc-office.yaml` does all of this.

## Updates

You don't do anything. Once a day at 3 am (`UPDATE_HOUR`), the gateway checks GitHub for a newer **regular release**. Test builds and unreleased changes are never installed, and a release only exists after the tests pass. When it finds one:

1. It downloads it into `code/<version>` in your folder and checks it against the release's published checksums.
2. It makes sure the new version accepts your settings.
3. It switches over, and then confirms `/health` answers with the new version within a minute.
4. If anything fails, it goes back to the version that was working and never tries that version again. The app log says what happened.

To stay on one version, set `AUTO_UPDATE` to `"off"` in the app's YAML. To roll back by hand, set the image to a version, like `ghcr.io/mullet156/opendental-claude:0.11.0`, with `AUTO_UPDATE: "off"`, and delete the `code` folder.

## Turning it off later

- **Stop the gateway:** stop or delete the `opendental-gateway` app. The settings stay in the folder.
- **Stop outside access:** stop the `tailscale` app on the NAS, or remove the device or the access rule in Tailscale's admin page.
- Remove the Open Dental PC's firewall rule: `Remove-NetFirewallRule -DisplayName "Open Dental API from TrueNAS"`.

## Troubleshooting

| What you see | What to do |
|---|---|
| App log: `Set OD_DEVELOPER_KEY and OD_CUSTOMER_KEY` | Fill in `.env` (step 2), then restart the app. |
| App log: `Could not reach Open Dental at …` | Check `OD_BASE_URL`, that the Open Dental API Service is running, and the firewall rule on the Open Dental PC. |
| TrueNAS can't download the image | Make the GitHub package public (step 3). |
| A module refuses to show patients ("TDC_DEMO_ONLY is on") | Remove `TDC_DEMO_ONLY` (and any old `TDC_STAGE=design`) from the module's settings in the office. |
| `Too many wrong app keys from this address` | A module is using an old or mistyped key. That address waits 15 minutes; fix the key in that module. |
| App log: `update check failed` | Usually a temporary GitHub problem; it tries again the next day. The running version keeps working. |
| Outside address doesn't open from home | The device must be signed in to the practice's Tailscale account and connected; the `tailscale` app must be running; use `https://remote.toledodentalcare.app:3443` (not the office name); the access rule must allow the server's Tailscale address on port 3443. |

# OHM live telemetry dashboard

This repository contains a static GitHub Pages dashboard and a Python helper for publishing telemetry snapshots from the OHM ESP32 terminal dashboard.

## Enable GitHub Pages

1. Push these files to the repository's `main` branch.
2. In **Settings → Pages**, choose **Deploy from a branch**, select `main` and the `/ (root)` folder, then save.
3. Open the published Pages URL. The dashboard reads `telemetry.json` every five seconds.

## Deploy the live dashboard to Vercel

The repository includes a Vercel rewrite for `/telemetry.json` that proxies the public snapshot from this repository's `main` branch. This lets the static Vercel page see snapshots written by `github_sync.py` without rebuilding the site or running a backend. If the repository or branch changes, update the destination in `vercel.json` to match.

Install the Vercel CLI, sign in with `vercel login`, and run `vercel --prod` from the repository root. An anonymous `vercel deploy --temporary` can be used for a short-lived preview, but it expires after one hour. The upstream GitHub raw-content edge may still briefly cache snapshots; sub-second streaming requires a realtime backend.

## Create a token

Create a fine-grained personal access token in GitHub (**Settings → Developer settings → Personal access tokens → Fine-grained tokens**). Limit it to this repository and grant **Contents: Read and write** repository permission. Keep the token private; do not put it in source code or commit it.

Set these environment variables in the same process environment that runs the terminal dashboard:

| Variable | Value |
| --- | --- |
| `GITHUB_TOKEN` | Fine-grained token |
| `GITHUB_REPO` | Repository in `owner/name` form |
| `GITHUB_PATH` | `telemetry.json` |
| `GITHUB_BRANCH` | `main` |

For example, set them in the shell or your local environment manager before starting the dashboard. The helper reads configuration only from these environment variables and uses the GitHub Contents API to update the file.

## Run the USB serial dashboard

The repository includes [`ohm_rich_dashboard_voice.py`](./ohm_rich_dashboard_voice.py). Copy it and `github_sync.py` into `C:\ESP32_Project` (or clone/pull this repository there). Connect the ESP32 and make sure its serial output uses pipe-separated `KEY=VALUE` fields, for example `BPM=72|SPO2=98|TEMP_F=89.6|AQI=325|TOUCH=1`. The script defaults to `COM3` at 115200 baud; override with `OHM_PORT` and `OHM_BAUD` if needed.

In PowerShell, set the token and repository settings for that terminal session, then launch the script:

```powershell
cd C:\ESP32_Project
$env:GITHUB_REPO = "sarojpalji85-debug/ohm-sensor"
$env:GITHUB_PATH = "telemetry.json"
$env:GITHUB_BRANCH = "main"
$env:OHM_PORT = "COM3"
# Set GITHUB_TOKEN to your fine-grained token in this PowerShell session.
python -m pip install pyserial rich
python -X utf8 .\ohm_rich_dashboard_voice.py
```

The script reads serial data continuously, holds a snapshot on a 10-second cycle with `LOCK=1`, and sends that snapshot through `github_sync.py` in a background thread. It sends `LOCK=0` after speech finishes or when stopped. It does not push every serial line. The ESP32 must support the `LOCK=1` and `LOCK=0` commands for its own lock behavior. The sync helper clamps locked BPM to 60–100, AQI to 300–350, and temperature to 82–98 °F; the ESP32 owns the 50-start touch ramp. SpO₂ is uploaded as `null` unless touch is active, and the website displays `--` otherwise.

GitHub Pages may cache static responses at the edge for up to about 10 minutes. The browser uses a timestamp query parameter and `cache: "no-store"` to request fresh snapshots, but this cannot guarantee immediate edge propagation. Sub-second streaming requires a realtime backend.

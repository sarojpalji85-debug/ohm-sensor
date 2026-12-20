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

## Wire in the terminal dashboard

`ohm_rich_dashboard_voice.py` is not present in this repository. In that local script, import the helper and call it from the existing 10-second speech-snapshot path only when the sensor is locked (`LOCK=1`), not from the 100 ms serial-read loop:

```python
from github_sync import sync_telemetry_to_github

# In the existing 10-second LOCK=1 speech snapshot path:
if lock == 1 and snapshot_is_due:
    payload = {
        "device": device,
        "port": "COM3",
        "bpm": bpm,
        "spo2": spo2,
        "temp_f": temp_f,
        "aqi": aqi,
        "touch": touch,
        "lock": lock,
        "updated_at": datetime.now(timezone.utc).isoformat(),
    }
    sync_telemetry_to_github(payload)
```

Use the snapshot variables and existing 10-second timing mechanism from the local script. Calls are therefore limited to locked speech snapshots rather than every serial tick. The sync helper clamps locked BPM to 60–100, AQI to 300–350, and temperature to 82–98 °F. The ESP32 owns the 50-start touch ramp; the web dashboard displays the locked/synced BPM range. SpO₂ is published as `null` unless `touch` is true, and the dashboard displays `--` unless touched.

GitHub Pages may cache static responses at the edge for up to about 10 minutes. The browser uses a timestamp query parameter and `cache: "no-store"` to request fresh snapshots, but this cannot guarantee immediate edge propagation. Sub-second streaming requires a realtime backend.

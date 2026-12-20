# OHM Hardware Console

The OHM Hardware Console is a static, dark-mode telemetry application for pairing a desktop browser directly with an OHM ESP32 over USB serial. Live USB frames are authoritative. Repository snapshots are a clearly labeled fallback shown only while USB serial is disconnected or unavailable.

On startup, a brief splash displays **ST JOSEPH COLLEGE**, then **OHM Sensor**, before revealing the console.

## Architecture and data sources

The browser opens the user-selected serial port with Web Serial at the configured baud rate, defaulting to 115200 baud. It parses newline-delimited frames continuously without waiting for speech or GitHub requests. Supported browsers are desktop Chrome, Edge, and Opera over HTTPS or localhost. The published Vercel site is served over HTTPS.

When no serial session is active, the console polls `./telemetry.json` every five seconds using a timestamp query and `cache: "no-store"`. This data is labeled **Repo snapshot** and never presented as live USB monitoring. Static hosting and upstream edge caches may delay updated snapshots; sub-second delivery requires a realtime backend.

The responsive 2×2 vitals grid displays BPM, SpO₂, temperature in °F, and AQI. The top bar contains connection and mode pills plus USB, OLED lock, speech, GitHub sync, and settings controls. A capped, reverse-chronological console records serial frames, source changes, and sync outcomes.

## Serial protocol

Inbound frames are newline-delimited and contain pipe-separated key/value pairs, including `BPM`, `SPO2`, `TEMP_F`, `AQI`, and `TOUCH` with a value of `1` or `0`. The browser sends line-terminated `LOCK=1` and `LOCK=0` commands for OLED locking and unlock. It may send `SET_BPM` when touch is active and a new BPM value arrives.

Once connected, BPM and SpO₂ continue updating while touch is detected; speech is manual and does not pause serial ingestion. Manual OLED Lock holds the AQI and temperature display, while BPM and SpO₂ continue updating on the OLED and in the browser. Optional auto-sync publishes an unlocked live snapshot every 15 seconds. Only one host process can own COM3 at a time: close the Python terminal dashboard and other serial monitors before connecting from the browser.

## ESP32 firmware bundle

The compatible sketch is `firmware/ohm_esp32_console/ohm_esp32_console.ino`; the Windows uploader is `tools/flash_esp32.ps1`. Run the uploader from the repository checkout in PowerShell; its default target is COM3 and it accepts alternate port, board, and Arduino root parameters. It uses an OHM-specific Arduino CLI configuration under `C:\ArduinoLibs`, checks for an installed ESP32 core, installs the required Arduino libraries when absent, compiles, and uploads. It does not stop Python processes, use stale build artifacts, or launch a second serial reader. Close the browser serial connection and any serial monitor before uploading. After upload, open the Vercel console and select the ESP32 in the USB picker.

When the browser connects over USB, it retries the ECG stream command for up to 20 seconds; the firmware samples at a target of 100 Hz and the page draws a rolling 200-sample raw ADC trace. The graph requires the updated firmware and connected ECG leads. It is a signal visualization only, not a medical-grade ECG or diagnostic tool.

The sketch infers touch from MAX30105 IR values above 30,000; calibrate that threshold against the actual sensor and placement. If pulse values remain blank, check the serial log for `MAX30105_OK=1`, `TOUCH=1`, rising `BEATS`, and `SPO2_SAMPLES=200`; `RED` and `IR` help diagnose placement and signal. The MAX30105 runs at 100 samples per second with averaging disabled to improve beat timing; SpO₂ uses a 200-sample (about two-second) red/IR window. The MQ-135 ADC is mapped to the requested 300–350 display range, which is not a calibrated or regulatory AQI measurement. BPM is derived from detected MAX30105 beats, with no synthetic startup value. SpO₂ uses a simple red/IR ratio-of-ratios estimate; it is experimental, not medically validated, and must be checked against a trusted reference before interpretation. Both BPM and SpO₂ are shown only while touch is active; otherwise they are `--` in the UI and SpO₂ is `null` in JSON. Displayed BPM is limited to 60–100 by the configured display rule.

## GitHub snapshot sync

The optional browser sync writes the root `telemetry.json` on branch `main` through the GitHub Contents API. Enable auto-sync in Settings to publish a live snapshot every 15 seconds, or use Sync GitHub manually. The fine-grained personal access token must be scoped to this repository with **Contents: Read and write** permission.

The token remains only in the current page session: it is not stored in local storage, cookies, source code, or logs. Reloading the page clears it. Configure the repository, branch, and path in Settings; the defaults are `sarojpalji85-debug/ohm-sensor`, `main`, and `telemetry.json`. Do not paste the token into chat or commit it.

Published snapshots include `device`, `port`, `bpm`, `spo2`, `temp_f`, `aqi`, `touch`, `lock`, and UTC `updated_at`. Display and sync bounds are BPM 60–100 when touched, AQI 300–350, and temperature 82–98 °F. The firmware reports detected MAX30105 beats and does not synthesize a startup BPM. SpO₂ is shown and published only when touch is active; otherwise it is `--` in the UI and `null` in the JSON.

## Deployment and verification

Vercel serves the static console at `https://ohm-sensor.vercel.app` and rewrites `/telemetry.json` to the public repository snapshot. To deploy updates, sign in with the Vercel CLI and run a production deployment from the repository root. GitHub-to-Vercel automatic deployments require a GitHub Login Connection in Vercel.

For a live-session check, open the Vercel URL in a supported desktop browser, confirm the console reports Web Serial support, connect the ESP32 from the USB picker, and verify that the source pill changes to **USB Serial** and readings update from incoming frames. Disconnect the device to confirm the console switches to the clearly labeled repository fallback. Pressing Speak reads a snapshot without stopping measurement; with auto-sync enabled and a valid token, periodic snapshots are published without locking the OLED.

The Python `ohm_rich_dashboard_voice.py` and `github_sync.py` are an alternative local terminal workflow. Voice is off by default; set `OHM_VOICE=1` to enable it. The terminal keeps reading serial while voice playback runs. Do not run that serial reader at the same time as the browser console because the operating system allows only one process to hold the USB serial port.

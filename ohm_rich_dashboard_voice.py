"""Read OHM ESP32 telemetry over serial and publish locked snapshots."""

import os
import re
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone

from github_sync import sync_telemetry_to_github

try:
    import serial
except ImportError:
    print("Missing pyserial. Install it with: python -m pip install pyserial rich", file=sys.stderr)
    raise SystemExit(1)

try:
    from rich.console import Console
    from rich.live import Live
    from rich.table import Table
except ImportError:
    Console = Live = Table = None


PORT = os.environ.get("OHM_PORT", "COM3")
BAUD = int(os.environ.get("OHM_BAUD", "115200"))
MEASURE_SECONDS = 10.0
VOICE_ENABLED = os.environ.get("OHM_VOICE", "1") != "0"

_console = Console() if Console is not None else None
_number_pattern = re.compile(r"-?\d+(?:\.\d+)?")


def parse_ohm_line(line: str) -> dict[str, str]:
    """Parse pipe-separated serial fields such as BPM=72|TOUCH=1."""
    fields = {}
    for part in line.strip().split("|"):
        if "=" in part:
            key, value = part.split("=", 1)
            fields[key.strip().upper()] = value.strip()
    return fields


def _number(value: str | None) -> int | float | None:
    if not value:
        return None
    match = _number_pattern.search(value)
    if not match:
        return None
    number = float(match.group())
    return int(number) if number.is_integer() else number


def _is_touched(value: str) -> bool:
    return value.strip().upper() in {"1", "TRUE", "YES", "ON", "HIGH"}


def _update_state(state: dict, fields: dict[str, str]) -> None:
    if "TOUCH" in fields:
        state["touch"] = _is_touched(fields["TOUCH"])
        if not state["touch"]:
            state["bpm"] = None
            state["spo2"] = None
    if "BPM" in fields:
        bpm = _number(fields["BPM"])
        state["bpm"] = bpm if bpm is not None and 20 < bpm < 250 and state["touch"] else None
    if "SPO2" in fields:
        state["spo2"] = _number(fields["SPO2"]) if state["touch"] else None
    if "TEMP_F" in fields:
        temp_f = _number(fields["TEMP_F"])
        state["temp_f"] = temp_f if temp_f is not None and -40 <= temp_f <= 160 else None
    if "AQI" in fields:
        state["aqi"] = _number(fields["AQI"])
    if fields.get("DEVICE"):
        state["device"] = fields["DEVICE"]


def _send_command(connection, command: str) -> None:
    try:
        connection.write((command + "\n").encode("ascii"))
        connection.flush()
    except (OSError, serial.SerialException) as error:
        print(f"Serial command {command!r} failed: {error}", file=sys.stderr)


def _speak_async(text: str, done: threading.Event) -> None:
    def speak() -> None:
        try:
            if not VOICE_ENABLED:
                return
            if os.name != "nt":
                print("Voice output is available only on Windows; continuing without speech.")
                return
            safe_text = text.replace("'", "''")
            command = (
                "Add-Type -AssemblyName System.Speech; "
                "$speaker = New-Object System.Speech.Synthesis.SpeechSynthesizer; "
                f"$speaker.Speak('{safe_text}');"
            )
            result = subprocess.run(
                ["powershell", "-NoProfile", "-Command", command],
                check=False,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                text=True,
            )
            if result.returncode:
                print(f"Voice output failed: {result.stderr.strip()}", file=sys.stderr)
        finally:
            done.set()

    threading.Thread(target=speak, daemon=True).start()


def _start_sync(snapshot: dict, port: str, status: dict, worker: dict) -> None:
    active = worker.get("thread")
    if active is not None and active.is_alive():
        status["github"] = "BUSY - previous upload pending"
        return

    payload = {
        "device": snapshot["device"],
        "port": port,
        "bpm": snapshot["bpm"],
        "spo2": snapshot["spo2"] if snapshot["touch"] else None,
        "temp_f": snapshot["temp_f"],
        "aqi": snapshot["aqi"],
        "touch": snapshot["touch"],
        "lock": 1,
        "updated_at": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
    }

    def upload() -> None:
        status["github"] = "UPLOADING"
        status["github"] = "OK" if sync_telemetry_to_github(payload) else "ERROR"

    thread = threading.Thread(target=upload, daemon=True)
    worker["thread"] = thread
    thread.start()


def _dashboard_table(state: dict, mode: str, github_status: str, serial_status: str):
    table = Table(title="OHM Sensor Terminal Dashboard", expand=False)
    table.add_column("Metric", style="cyan", width=10)
    table.add_column("Value", style="bold white", width=16)
    table.add_column("Status", style="dim", width=32)
    table.add_row("BPM", str(state["bpm"]) if state["bpm"] is not None else "--", mode)
    table.add_row(
        "SpO2",
        str(state["spo2"]) if state["touch"] and state["spo2"] is not None else "--",
        "Finger detected" if state["touch"] else "Touch required",
    )
    table.add_row("TEMP", f'{state["temp_f"]} F' if state["temp_f"] is not None else "-- F", "ESP32 serial")
    table.add_row("AQI", str(state["aqi"]) if state["aqi"] is not None else "--", "ESP32 serial")
    table.add_row("GitHub", github_status, os.environ.get("GITHUB_REPO", "local only"))
    table.add_row("Serial", serial_status, f"Port {PORT} @ {BAUD}")
    return table


def main() -> None:
    state = {
        "device": "OHM-ESP32",
        "bpm": None,
        "spo2": None,
        "temp_f": None,
        "aqi": None,
        "touch": False,
    }
    status = {"github": "IDLE"}
    worker = {"thread": None}
    speech_done = threading.Event()
    last_snapshot = time.monotonic()

    try:
        connection = serial.Serial(PORT, BAUD, timeout=0.15)
    except (OSError, serial.SerialException) as error:
        print(f"Cannot open {PORT} at {BAUD} baud: {error}", file=sys.stderr)
        raise SystemExit(1)

    try:
        if Live is not None and _console is not None:
            with Live(console=_console, refresh_per_second=8, screen=False) as live:
                _run_loop(connection, state, status, worker, speech_done, last_snapshot, live)
        else:
            print("Rich is not installed; showing plain terminal status.")
            _run_loop(connection, state, status, worker, speech_done, last_snapshot, None)
    except KeyboardInterrupt:
        print("\nStopping OHM dashboard.")
    finally:
        _send_command(connection, "LOCK=0")
        connection.close()


def _run_loop(connection, state, status, worker, speech_done, last_snapshot, live) -> None:
    locked = False
    serial_status = "ONLINE"
    last_sent_bpm = None
    while True:
        if not locked:
            try:
                line = connection.readline().decode("utf-8", errors="replace").strip()
            except (OSError, serial.SerialException) as error:
                serial_status = f"READ ERROR: {error}"
                line = ""
            if line:
                serial_status = "ONLINE"
                _update_state(state, parse_ohm_line(line))
                if not state["touch"]:
                    last_sent_bpm = None
                elif state["bpm"] is not None and state["bpm"] != last_sent_bpm:
                    _send_command(connection, f"SET_BPM={state['bpm']}")
                    last_sent_bpm = state["bpm"]

        now = time.monotonic()
        if not locked and now - last_snapshot >= MEASURE_SECONDS:
            snapshot = state.copy()
            _send_command(connection, "LOCK=1")
            locked = True
            speech_done.clear()
            _start_sync(snapshot, PORT, status, worker)
            bpm = snapshot["bpm"] if snapshot["bpm"] is not None else "no reading"
            temp = snapshot["temp_f"] if snapshot["temp_f"] is not None else "no reading"
            _speak_async(
                f"BPM {bpm}, oxygen {snapshot['spo2'] if snapshot['touch'] else 'no reading'}, "
                f"temperature {temp} Fahrenheit, air quality {snapshot['aqi']}.",
                speech_done,
            )

        if locked and speech_done.is_set():
            _send_command(connection, "LOCK=0")
            locked = False
            last_snapshot = time.monotonic()

        mode = "LOCKED (SPEAKING)" if locked else "MEASURING"
        if live is not None:
            live.update(_dashboard_table(state, mode, status["github"], serial_status))
        else:
            print(
                f"\r{mode} | BPM {state['bpm'] or '--'} | AQI {state['aqi'] or '--'} "
                f"| TEMP {state['temp_f'] or '--'} F | SpO2 "
                f"{state['spo2'] if state['touch'] and state['spo2'] is not None else '--'} "
                f"| GitHub {status['github']} | Serial {serial_status}",
                end="",
                flush=True,
            )
        time.sleep(0.02)


if __name__ == "__main__":
    main()

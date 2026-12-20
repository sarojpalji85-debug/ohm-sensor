"""Publish OHM telemetry snapshots to a GitHub repository."""

import base64
import json
import os
import sys
from urllib.error import HTTPError, URLError
from urllib.parse import quote
from urllib.request import Request, urlopen


_FIELDS = ("device", "port", "bpm", "spo2", "temp_f", "aqi", "touch", "lock", "updated_at")
_API_ROOT = "https://api.github.com"


def _is_enabled(value: object) -> bool:
    return value is True or value == 1 or value == "1"


def _bounded(value: object, minimum: float, maximum: float) -> object:
    if value is None:
        return None
    if isinstance(value, bool):
        raise ValueError("telemetry readings must be numbers")
    number = float(value)
    if not number == number or number in (float("inf"), float("-inf")):
        raise ValueError("telemetry readings must be finite numbers")
    return min(maximum, max(minimum, number))


def _snapshot(payload: dict) -> dict:
    missing = [field for field in _FIELDS if field not in payload]
    if missing:
        raise ValueError(f"telemetry payload is missing fields: {', '.join(missing)}")

    snapshot = {field: payload[field] for field in _FIELDS}
    if not isinstance(snapshot["device"], str) or not isinstance(snapshot["port"], str):
        raise ValueError("device and port must be strings")
    if not isinstance(snapshot["updated_at"], str):
        raise ValueError("updated_at must be a string")

    snapshot["aqi"] = _bounded(snapshot["aqi"], 300, 350)
    snapshot["temp_f"] = _bounded(snapshot["temp_f"], 82, 98)
    if _is_enabled(snapshot["lock"]):
        snapshot["bpm"] = _bounded(snapshot["bpm"], 60, 100)
    if not _is_enabled(snapshot["touch"]):
        snapshot["spo2"] = None
    return snapshot


def _request(url: str, token: str, method: str = "GET", body: bytes | None = None) -> Request:
    headers = {
        "Accept": "application/vnd.github+json",
        "Authorization": f"Bearer {token}",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "ohm-sensor-telemetry-sync",
    }
    if body is not None:
        headers["Content-Type"] = "application/json"
    return Request(url, data=body, headers=headers, method=method)


def sync_telemetry_to_github(payload: dict) -> bool:
    """Write a telemetry snapshot to GitHub's Contents API.

    Configure GITHUB_TOKEN, GITHUB_REPO, GITHUB_PATH, and GITHUB_BRANCH in
    the process environment. Returns False and reports configuration/API
    failures to stderr.
    """
    config = {
        key: os.environ.get(key)
        for key in ("GITHUB_TOKEN", "GITHUB_REPO", "GITHUB_PATH", "GITHUB_BRANCH")
    }
    missing = [key for key, value in config.items() if not value]
    if missing:
        print(f"GitHub telemetry sync skipped: missing {', '.join(missing)}", file=sys.stderr)
        return False

    try:
        snapshot = _snapshot(payload)
        repo = config["GITHUB_REPO"]
        path = config["GITHUB_PATH"]
        branch = config["GITHUB_BRANCH"]
        token = config["GITHUB_TOKEN"]
        assert repo is not None and path is not None and branch is not None and token is not None

        encoded_repo = quote(repo, safe="/")
        encoded_path = quote(path, safe="/")
        encoded_branch = quote(branch, safe="")
        contents_url = f"{_API_ROOT}/repos/{encoded_repo}/contents/{encoded_path}"
        branch_query = f"?ref={encoded_branch}"

        sha = None
        try:
            with urlopen(_request(contents_url + branch_query, token), timeout=15) as response:
                sha = json.loads(response.read().decode("utf-8")).get("sha")
        except HTTPError as error:
            if error.code != 404:
                raise

        document = (json.dumps(snapshot, indent=2, allow_nan=False) + "\n").encode("utf-8")
        body_fields = {
            "message": "Update OHM telemetry snapshot",
            "content": base64.b64encode(document).decode("ascii"),
            "branch": branch,
        }
        if sha:
            body_fields["sha"] = sha
        body = json.dumps(body_fields).encode("utf-8")
        with urlopen(_request(contents_url, token, method="PUT", body=body), timeout=15) as response:
            response.read()
        return True
    except (HTTPError, URLError, OSError, ValueError, TypeError, KeyError) as error:
        print(f"GitHub telemetry sync failed: {error}", file=sys.stderr)
        return False

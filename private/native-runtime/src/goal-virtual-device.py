"""Apply this Agent's commands to a software-only ledger, never to a pump."""
import json
import os
import re
import sqlite3
import sys
import time
import urllib.request
from contextlib import closing
from decimal import Decimal
from pathlib import Path

DEVICE = "virtual-simulation-relocated-20261116"
PREFIX = "sweet-goal-server-v1/"
API = "http://127.0.0.1:54221/api/v1/commands/"
NUMBER = r"(?:0|[1-9][0-9]*)(?:\.[0-9]+)?"
FORMATS = {
    "simulation_record_carbs": (rf"CARBS ({NUMBER})", ("carbsG",)),
    "simulation_bolus": (rf"BOLUS ({NUMBER})", ("insulinU",)),
    "simulation_temp_basal_absolute": (rf"BASAL ({NUMBER}) ([1-9][0-9]*)", ("rateUph", "durationMinutes")),
    "simulation_temp_basal_percent": (rf"BASAL (0|[1-9][0-9]*) ([1-9][0-9]*)", ("percent", "durationMinutes")),
    "simulation_cancel_temp_basal": (r"BASAL STOP", ()),
}


def decode(reason, command):
    marker = reason.split(" ", 1)[0]
    if not marker.startswith(PREFIX):
        raise ValueError("not a Sweet Goal operation")
    tool = marker[len(PREFIX):]
    pattern, fields = FORMATS[tool]
    match = re.fullmatch(pattern, command)
    if not match or len(command) > 100:
        raise ValueError("malformed command")
    values = dict(zip(fields, match.groups()))
    if any(Decimal(values.get(field, "1")) <= 0 for field in ("carbsG", "insulinU")):
        raise ValueError("invalid positive operand")
    return tool, values


def log(event, **fields):
    print(json.dumps({"event": event, **fields}, separators=(",", ":")), flush=True)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def send_result(key, command_id, status, message):
    if not re.fullmatch(r"cmd_[a-zA-Z0-9_-]+", command_id):
        raise ValueError("invalid command identity")
    body = json.dumps({"status": status, "result": message}).encode()
    request = urllib.request.Request(API + command_id + "/result", data=body, headers={
        "Content-Type": "application/json", "X-API-Key": key,
    })
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    with opener.open(request, timeout=10) as response:
        if json.load(response).get("status") != "ok":
            raise ValueError("receipt not accepted")


def process_pending(source, ledger, key, reporter=send_result):
    # The relay's normal pending API intentionally returns nothing. This local
    # adapter sees only this service's namespace and this one virtual identity.
    rows = source.execute(
        "SELECT command_id, cmd, reason FROM commands "
        "WHERE device_id=? AND status='approved' AND substr(reason,1,?)=? "
        "ORDER BY created_at, command_id LIMIT 64", (DEVICE, len(PREFIX), PREFIX),
    ).fetchall()
    for command_id, command, reason in rows:
        if not re.fullmatch(r"cmd_[a-zA-Z0-9_-]+", command_id):
            continue
        try:
            tool, values = decode(reason, command)
            status, message = "success", "Sweet Goal software virtual device: recorded " + command + "; no physical delivery or physiological effect."
        except (KeyError, ValueError):
            tool, values = None, {}
            status, message = "error", "Sweet Goal software virtual device rejected the command schema."
        # The ledger is the simulated device's authoritative treatment/event
        # record. The unique key makes repeated receipt attempts non-mutating.
        with ledger:
            inserted = ledger.execute(
                "INSERT OR IGNORE INTO operations VALUES (?, ?, ?, ?, ?, ?, ?)",
                (command_id, DEVICE, command, tool, json.dumps(values), status, time.time()),
            ).rowcount
            saved = ledger.execute(
                "SELECT device_id, command, status FROM operations WHERE id=?", (command_id,),
            ).fetchone()
            if saved != (DEVICE, command, status):
                raise RuntimeError("virtual operation identity changed")
        if inserted:
            log("virtual_device_recorded", operationId=command_id, status=status)
        try:
            reporter(key, command_id, status, message)
            log("virtual_device_receipt_posted", operationId=command_id, status=status)
        except (OSError, ValueError):
            # The next scan checks relay status first. Only the result can be
            # retried; never reinsert or resubmit the underlying command.
            log("virtual_device_receipt_pending", operationId=command_id)


def init_ledger(ledger):
    ledger.execute(
        "CREATE TABLE IF NOT EXISTS operations (id TEXT PRIMARY KEY, device_id TEXT NOT NULL, "
        "command TEXT NOT NULL, tool TEXT, parameters TEXT NOT NULL, status TEXT NOT NULL, applied_at REAL NOT NULL)"
    )


def main(config_file, ledger_path):
    os.umask(0o077)
    config_path = Path(config_file)
    if config_path.stat().st_mode & 0o077:
        raise ValueError("private configuration required")
    config = json.loads(config_path.read_text())
    if config["device_id"] != DEVICE or not config["api_key"]:
        raise ValueError("unexpected virtual device")
    # Explicitly select the known isolated instance, never the main AAPS DB.
    simulation_db = Path.home() / "apps/aaps-relocated-20261116/simulation/data/aaps.db"
    with closing(sqlite3.connect(simulation_db.as_uri() + "?mode=ro", uri=True, timeout=10)) as source:
        source.execute("PRAGMA query_only=ON")
        with closing(sqlite3.connect(ledger_path, timeout=10)) as ledger:
            ledger.execute("PRAGMA synchronous=FULL")
            init_ledger(ledger)
            log("virtual_device_ready", deviceId=DEVICE)
            while True:
                try:
                    process_pending(source, ledger, config["api_key"])
                except sqlite3.OperationalError as error:
                    log("virtual_device_scan_delayed", kind=type(error).__name__)
                time.sleep(2)


if __name__ == "__main__":
    main(*sys.argv[1:])

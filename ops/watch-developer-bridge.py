"""Reconcile the project bridge on the Docker host. Run one watcher per project."""
import fcntl
import http.client
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import time

project = Path(__file__).resolve().parents[1]
storage = project / "private/developer-bridge"
name = f"codex-bridge-{os.getuid()}-{project.name}"
control = Path(os.getenv("CODEX_HOME", Path.home() / ".codex")) / "app-server-control/app-server-control.sock"


def docker(*args):
    return subprocess.run(["docker", *args], capture_output=True, text=True, timeout=25)


def responds():
    # An unknown route is a cheap HTTP round trip that never touches a session.
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(4)
        try:
            client.connect(str(storage / "console.sock"))
            client.sendall(b"GET /bridge-probe HTTP/1.0\r\n\r\n")
            response = http.client.HTTPResponse(client)
            response.begin()
            return response.status == 404
        except (OSError, http.client.HTTPException):
            return False


def cli_agents_responds():
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(3)
        try:
            client.connect(str(storage / "cli-agents.sock"))
            client.sendall(b"GET /api/developer/sessions/agents HTTP/1.0\r\n\r\n")
            response = http.client.HTTPResponse(client)
            response.begin()
            return response.status == 200
        except (OSError, http.client.HTTPException):
            return False


def ensure_cli_agents():
    if cli_agents_responds():
        return
    node_bin = project / "runtime/bin/node"
    env = os.environ.copy()
    env["DEVELOPER_PROJECT_DIR"] = str(project)
    env["DEVELOPER_BRIDGE_DIR"] = str(storage)
    with (storage / "cli-agents.log").open("a") as log:
        subprocess.Popen(
            [str(node_bin), str(project / "ops/host-cli-agents-server.mjs")],
            stdin=subprocess.DEVNULL, stdout=log, stderr=log,
            env=env, start_new_session=True,
        )


def check():
    info = docker("container", "inspect", name)
    if info.returncode:
        if "No such" not in info.stderr:
            raise RuntimeError("Docker inspect unavailable")
        return "container missing", True
    container = json.loads(info.stdout)[0]
    if container["Config"]["Labels"].get("sweet.codex-bridge-project") != str(project):
        raise RuntimeError("unexpected container owner")
    if not container["State"]["Running"]:
        return "container stopped", True
    if not control.is_socket():
        return "waiting for Codex", False
    target = control.stat()
    inside = docker("exec", "--user", f"{os.getuid()}:{os.getgid()}", name, "stat", "-Lc", "%d:%i", "/codex-control/app-server-control.sock")
    if inside.returncode and "No such file" not in inside.stderr:
        raise RuntimeError("Docker exec unavailable")
    if inside.stdout.strip() != f"{target.st_dev}:{target.st_ino}":
        return "Codex socket mount stale", True
    if not responds():
        return "bridge HTTP unavailable", True
    return "ready", False


if __name__ == "__main__":
    storage.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (storage / "watcher.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            sys.exit(0)
        previous, failures = None, 0
        while True:
            try:
                ensure_cli_agents()
                status, repair = check()
                failures = failures + 1 if repair and previous == status else int(repair)
                if previous != status:
                    print(time.strftime("%F %T"), status, flush=True)
                previous = status
                if failures >= 2:
                    # A stopped or newly created adapter can usually reuse its mounts.
                    if not (status == "container stopped" and docker("start", name).returncode == 0):
                        subprocess.run([sys.executable, str(project / "ops/run-developer-bridge.py"), "--repair"],
                                       check=True, timeout=90)
                    failures = 0
            except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
                print(time.strftime("%F %T"), type(error).__name__, flush=True)
                failures = 0
            time.sleep(15)

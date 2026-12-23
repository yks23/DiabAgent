"""Start the project-scoped Codex adapter next to the existing web console."""
import json
import os
import subprocess
import sys
from pathlib import Path

project = Path(__file__).resolve().parents[1]
control = Path(os.getenv("CODEX_HOME", Path.home() / ".codex")) / "app-server-control"
control = control.resolve()
pointer = control / "app-server-control.sock"
# Codex creates the leaf socket on demand. The control symlink persists across boots.
target = pointer.resolve(strict=False)
socket_dir = Path("/tmp") / f"codex-daemon-{os.getuid()}"
if pointer.is_symlink() and target.parent != socket_dir:
    raise SystemExit("Unexpected Codex control socket location; inspect the host path before mounting")
control.mkdir(mode=0o700, parents=True, exist_ok=True)

storage = project / "private" / "developer-bridge"
storage.mkdir(mode=0o700, exist_ok=True)
goals = project / 'private' / 'feedback-goals'
goals.mkdir(mode=0o700, exist_ok=True)
name = f"codex-bridge-{os.getuid()}-{project.name}"
label = "sweet.codex-bridge-project"
configuration = [
    "docker", "run", "-d", "--name", name, "--label", f"{label}={project}",
    "--restart", "always", "--init", "--network", "none", "--read-only",
    "--user", "0:0", "--cap-drop", "ALL", "--cap-add", "CHOWN",
    "--cap-add", "SETUID", "--cap-add", "SETGID",
    "--env", f"BRIDGE_UID={os.getuid()}", "--env", f"BRIDGE_GID={os.getgid()}",
    "--env", f"CODEX_SOCKET_DIR={socket_dir}",
    "--security-opt", "no-new-privileges", "--pids-limit", "64",
    "--memory", "512m", "--log-opt", "max-size=2m", "--log-opt", "max-file=2",
    "--env", f"DEVELOPER_PROJECT_DIR={project}",
    "--env", "DEVELOPER_CODEX_SOCKET=/codex-control/app-server-control.sock",
]
mounts = {
    project / "runtime/bin/node": "/usr/local/bin/node",
    project / "ops/developer-session-bridge.mjs": "/app/ops/developer-session-bridge.mjs",
    project / "ops/feedback-codex-goal.mjs": "/app/ops/feedback-codex-goal.mjs",
    project / "ops/feedback-codex-files.mjs": "/app/ops/feedback-codex-files.mjs",
    project / "ops/codex-development.mjs": "/app/ops/codex-development.mjs",
    project / "ops/codex-thread-actions.mjs": "/app/ops/codex-thread-actions.mjs",
    project / "ops/codex-steering.mjs": "/app/ops/codex-steering.mjs",
    project / "ops/codex-live.mjs": "/app/ops/codex-live.mjs",
    project / "harness/src/developer-session-link.mjs": "/app/harness/src/developer-session-link.mjs",
    project / "harness/node_modules/ws": "/app/harness/node_modules/ws",
    control: "/codex-control",
    project / "ops/start-developer-bridge.sh": "/app/start-bridge.sh",
}
# Legacy bind syntax enables Docker's create-mountpoint behaviour on restart.
configuration.extend(["-v", f"{socket_dir}:{socket_dir}:rw"])
for source, target in mounts.items():
    if not source.exists():
        raise SystemExit(f"Missing bridge dependency: {source}")
    configuration.extend(["--mount", f"type=bind,src={source},dst={target},readonly"])
configuration.extend(["--mount", f"type=bind,src={goals},dst=/feedback-goals",
                      "--mount", f"type=bind,src={storage},dst=/bridge",
                      "ubuntu:22.04", "/bin/sh", "/app/start-bridge.sh"])
old = subprocess.run(["docker", "container", "inspect", name], capture_output=True, text=True)
if old.returncode == 0:
    if json.loads(old.stdout)[0]["Config"]["Labels"].get(label) != str(project):
        raise SystemExit(f"Container name already in use: {name}")
    subprocess.run(["docker", "stop", name], check=True)
    subprocess.run(["docker", "rm", name], check=True)
subprocess.run(configuration, check=True)


def ensure_host_cli_agents():
    """Ensure the host-side CLI agent runner (agy/claude) is listening on cli-agents.sock."""
    import socket as sock_mod
    import http.client
    cli_sock = storage / "cli-agents.sock"
    alive = False
    if cli_sock.exists():
        try:
            with sock_mod.socket(sock_mod.AF_UNIX) as client:
                client.settimeout(2)
                client.connect(str(cli_sock))
                client.sendall(b"GET /api/developer/sessions/agents HTTP/1.0\r\n\r\n")
                resp = http.client.HTTPResponse(client)
                resp.begin()
                alive = resp.status == 200
        except OSError:
            alive = False
    if not alive:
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


ensure_host_cli_agents()

if "--repair" not in sys.argv:
    with (storage / "watcher.log").open("a") as log:
        subprocess.Popen([sys.executable, str(project / "ops/watch-developer-bridge.py")],
                         stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True)

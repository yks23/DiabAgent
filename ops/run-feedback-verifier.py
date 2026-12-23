"""Run the feedback regression VM in its own offline container."""
import argparse
import json
import os
from pathlib import Path
import subprocess

parser = argparse.ArgumentParser()
parser.add_argument("--fixture-dir", type=Path, help="use a separate temporary socket and container for testing")
args = parser.parse_args()
project = Path(__file__).resolve().parents[1]
storage = (args.fixture_dir or project / "private" / "feedback-verifier").resolve()
storage.mkdir(mode=0o700, parents=True, exist_ok=True)
name = f"feedback-verifier-{os.getuid()}-{project.name}"
if args.fixture_dir:
    if storage.parent != Path("/tmp") or not storage.name.startswith("feedback-verifier-"):
        raise SystemExit("Expected a temporary feedback-verifier directory")
    name += "-" + storage.name
label = "sweet.feedback-verifier-dir"
configuration = ["docker", "run", "-d", "--name", name, "--label", f"{label}={storage}",
                 "--restart", "unless-stopped" if not args.fixture_dir else "no", "--init", "--network", "none",
                 "--read-only", "--user", f"{os.getuid()}:{os.getgid()}", "--cap-drop", "ALL",
                 "--security-opt", "no-new-privileges", "--cpus", "1", "--memory", "192m",
                 "--pids-limit", "32", "--log-opt", "max-size=2m", "--log-opt", "max-file=2"]
mounts = {"runtime/bin/node": "/usr/local/bin/node", "ops/feedback-verifier-runner.mjs": "/app/ops/feedback-verifier-runner.mjs"}
for module in ["quickjs-emscripten-core", "@jitl/quickjs-wasmfile-release-sync", "@jitl/quickjs-ffi-types"]:
    mounts["harness/node_modules/" + module] = "/app/harness/node_modules/" + module
for source, target in mounts.items():
    location = project / source
    if not location.exists():
        raise SystemExit(f"Missing verifier dependency: {location}")
    configuration.extend(["--mount", f"type=bind,src={location},dst={target},readonly"])
configuration.extend(["--mount", f"type=bind,src={storage},dst=/bridge", "ubuntu:22.04",
                      "/usr/bin/flock", "--no-fork", "--nonblock", "/bridge/listener.lock",
                      "/usr/local/bin/node", "/app/ops/feedback-verifier-runner.mjs"])
old = subprocess.run(["docker", "container", "inspect", name], capture_output=True, text=True)
if old.returncode == 0:
    if json.loads(old.stdout)[0]["Config"]["Labels"].get(label) != str(storage):
        raise SystemExit("Verifier container name belongs to a different deployment")
    subprocess.run(["docker", "stop", name], check=True)
    subprocess.run(["docker", "rm", name], check=True)
subprocess.run(configuration, check=True)

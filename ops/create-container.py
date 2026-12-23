import subprocess
import sys
from pathlib import Path

root = Path('/opt/diabagent')
name = 'diabagent-app'
exists = subprocess.run(['docker', 'inspect', name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
if exists.returncode == 0:
    raise SystemExit('Refusing to overwrite an existing container')
if not (root / 'ops/desired.json').exists():
    (root / 'ops/desired.json').write_text('{}\n')
(root / 'ops/desired.json').chmod(0o600)
subprocess.run(['docker', 'create', '--name', name, '--network', 'diabagent-net',
    '--user', '20042:20000', '--init', '--restart', 'unless-stopped', '--stop-timeout', '45',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--cpus', '2', '--memory', '2g',
    '--pids-limit', '256', '--log-opt', 'max-size=10m', '--log-opt', 'max-file=3',
    '--mount', f'type=bind,src={root},dst=/service',
    '--mount', f'type=bind,src={root}/ops/ca-certificates.crt,dst=/etc/ssl/certs/ca-certificates.crt,readonly',
    '--env', 'PATH=/service/runtime/bin:/usr/bin:/bin', '--env', 'HOME=/service/ops/home',
    '--env', 'NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt',
    '--env', 'HTTP_PROXY=http://10.0.0.10:3128', '--env', 'HTTPS_PROXY=http://10.0.0.10:3128',
    '--env', 'http_proxy=http://10.0.0.10:3128', '--env', 'https_proxy=http://10.0.0.10:3128',
    '--env', 'NO_PROXY=localhost,127.0.0.1,10.0.0.0/8,.svc,.cluster.local',
    '--env', 'no_proxy=localhost,127.0.0.1,10.0.0.0/8,.svc,.cluster.local',
    '--env', 'NODE_USE_ENV_PROXY=1', '--env', 'NODE_OPTIONS=--import=/service/ops/proxy-preload.mjs',
    '--workdir', '/service/harness', 'ubuntu:22.04',
    '/usr/bin/flock', '--no-fork', '--nonblock', '/service/ops/manager.lock',
    '/service/runtime/bin/node', '/service/ops/container-main.mjs'], check=True)
(root / 'ops/home').mkdir(mode=0o700, exist_ok=True)
subprocess.run([sys.executable, str(root / 'ops/run-developer-bridge.py')], check=True)
print('Created web console and deployed the project Codex bridge')

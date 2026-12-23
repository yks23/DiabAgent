import hashlib
import subprocess
from pathlib import Path

root = Path('/opt/diabagent/ops')
name = 'diabagent-aaps-main'
backup = root / 'aaps-main-before.py'
original = subprocess.check_output(['docker', 'exec', name, 'cat', '/app/app/main.py'])
assert b'ConsoleMount' not in original, 'Console route already installed; inspect first'
assert not backup.exists(), 'Backup already exists; inspect first'
backup.write_bytes(original)
backup.chmod(0o600)
updated = root / 'aaps-main-with-console.py'
updated.write_bytes(original + b'\nfrom app.console_mount import ConsoleMount\napp = ConsoleMount(app)\n')
updated.chmod(0o644)
(root / 'console_mount.py').chmod(0o644)
for local, remote in [(root / 'console_mount.py', '/app/app/console_mount.py'), (updated, '/app/app/main.py')]:
    subprocess.run(['docker', 'cp', str(local), name + ':' + remote], check=True)
subprocess.run(['docker', 'exec', name, 'python', '-c', 'from app.console_mount import ConsoleMount; import app.main'], check=True)
subprocess.run(['docker', 'restart', '--time', '15', name], check=True)
print('Added only /agent-console routing; original source SHA256=' + hashlib.sha256(original).hexdigest())

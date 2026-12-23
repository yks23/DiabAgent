import hashlib
import json
import subprocess
from pathlib import Path

root = Path('/opt/diabagent')
for relative in ['goal.json', 'console-key', 'relay-write-bindings.json']:
    assert (root / 'private' / relative).read_bytes() == (root / 'private-before-final' / relative).read_bytes(), relative
desired = root / 'ops/desired.json'
assert json.loads(desired.read_text()) == {}, 'Inspect existing enablement before activation'
desired.write_text('{"legacy":true}\n')
desired.chmod(0o600)
subprocess.run(['docker', 'start', 'diabagent-app'], check=True)
print('Restored original legacy Agent enablement; original settings/key/allowlist unchanged')

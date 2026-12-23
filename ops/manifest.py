import hashlib
import json
import os
import sys
from pathlib import Path

root = Path(sys.argv[1])
result = {}
for prefix in sys.argv[2:]:
    for parent, dirs, files in os.walk(root / prefix):
        dirs.sort()
        for name in sorted(files):
            file = Path(parent) / name
            relative = str(file.relative_to(root))
            if file.is_symlink():
                result[relative] = {'symlink': os.readlink(file)}
            elif file.is_file():
                digest = hashlib.sha256()
                with file.open('rb') as stream:
                    for chunk in iter(lambda: stream.read(1024 * 1024), b''):
                        digest.update(chunk)
                result[relative] = {'sha256': digest.hexdigest(), 'size': file.stat().st_size,
                                    'mode': file.stat().st_mode & 0o777}
print(json.dumps(result, sort_keys=True))

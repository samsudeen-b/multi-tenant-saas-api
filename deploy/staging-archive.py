#!/usr/bin/python3
from pathlib import Path, PurePosixPath
import sys
import tarfile


def extract(archive, destination):
    seen = set()
    size = 0
    with tarfile.open(archive, 'r:gz') as source:
        for member in source:
            path = PurePosixPath(member.name)
            if (not path.parts or path.is_absolute() or '..' in path.parts or path in seen
                    or path.parts[0] not in {'package.json', 'package-lock.json', 'src', 'node_modules'}
                    or (path.parts[0].endswith('.json') and (len(path.parts) != 1 or not member.isreg()))
                    or not (member.isdir() or member.isreg())):
                raise ValueError('Unexpected release archive entry')
            seen.add(path)
            size += member.size
            if len(seen) > 20_000 or size > 100 * 1024 * 1024:
                raise ValueError('Release archive exceeds extraction limits')
            # Independently reject links and special files before applying the data filter.
            source.extract(member, path=destination, filter='data')
    for required in ('package.json', 'package-lock.json', 'src/server.ts', 'node_modules/pg/package.json'):
        if not (destination / required).is_file():
            raise ValueError('Incomplete release archive')


if __name__ == '__main__':
    try:
        extract(Path(sys.argv[1]), Path(sys.argv[2]))
    except (OSError, ValueError, tarfile.TarError):
        sys.exit('Invalid or incomplete staging archive')

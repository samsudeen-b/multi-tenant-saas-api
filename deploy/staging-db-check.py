#!/usr/bin/python3
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from urllib.parse import unquote, urlsplit


def check_database():
    credential = Path(os.environ['CREDENTIALS_DIRECTORY']) / 'DATABASE_URL'
    url = urlsplit(credential.read_text().rstrip('\n'))
    if (url.scheme not in ('postgres', 'postgresql') or url.hostname != '127.0.0.1'
            or not url.username or not url.password or not url.path[1:]
            or url.query or url.fragment):
        raise ValueError('Expected the documented loopback PostgreSQL URL')

    def pgpass_field(value):
        value = unquote(value)
        if any(ord(char) < 32 or ord(char) == 127 for char in value):
            raise ValueError('Invalid PostgreSQL credential')
        return value.replace('\\', '\\\\').replace(':', '\\:')

    port = str(url.port or 5432)
    with tempfile.TemporaryDirectory() as directory:
        password_file = Path(directory) / 'pgpass'
        with os.fdopen(os.open(password_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as password:
            fields = ('127.0.0.1', port, url.path[1:], url.username, url.password)
            password.write(':'.join(map(pgpass_field, fields)) + '\n')
        env = {
            'PGHOST': '127.0.0.1', 'PGPORT': port, 'PGUSER': unquote(url.username),
            'PGDATABASE': unquote(url.path[1:]), 'PGPASSFILE': str(password_file),
            'PGCONNECT_TIMEOUT': '5', 'PGOPTIONS': '-c statement_timeout=5000',
        }
        subprocess.run(
            ['/usr/bin/psql', '-Xqw', '-v', 'ON_ERROR_STOP=1', '-f',
             str(Path(__file__).with_suffix('.sql'))], env=env,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True, timeout=12,
        )


if __name__ == '__main__':
    try:
        check_database()
    except (OSError, ValueError, KeyError, subprocess.SubprocessError):
        sys.exit('Staging database check failed. Verify the runtime credential, schema and grants.')

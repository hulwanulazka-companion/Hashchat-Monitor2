#!/usr/bin/env python3
"""Rikku mengisi sendiri: email/password Hashchat disimpan ke .credentials.json (chmod 600) di folder ini."""
import getpass, json, os, tempfile
from pathlib import Path

target = Path(__file__).resolve().parent / '.credentials.json'
email = input('Email Hashchat: ').strip()
password = getpass.getpass('Password Hashchat (tersembunyi): ')
if not email or not password:
    raise SystemExit('Email dan password wajib diisi')
fd, temporary = tempfile.mkstemp(prefix='.credentials-', dir=target.parent)
try:
    os.fchmod(fd, 0o600)
    with os.fdopen(fd, 'w', encoding='utf-8') as stream:
        json.dump({'email': email, 'password': password}, stream)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temporary, target)
except BaseException:
    if os.path.exists(temporary):
        os.unlink(temporary)
    raise
print(f'Credential tersimpan di {target} (permission 600). Nilainya tidak ditampilkan.')

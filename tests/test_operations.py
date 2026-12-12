import io
import os
import sqlite3
import tarfile
from dataclasses import replace

import pytest

from tests.images import PNG
from fastapi.testclient import TestClient

from backend.api import create_app
from backend.manage import backup, check_config, restore, save_secret
from backend.db import connect, initialize
from tests.test_api import HEADERS, PASSWORD, register, course, note, settings_at
from tests.test_auth import token_for


def test_archive_itself_clears_session_and_mail_credentials(tmp_path):
    settings = settings_at(tmp_path / 'source')
    with TestClient(create_app(settings), headers=HEADERS) as client:
        user = register(client)
        course_id = course(client)
        client.post(f'/api/courses/{course_id}/invite', json={'role': 'viewer'}).raise_for_status()
        client.post('/api/auth/forgot-password', json={'email': user['email']}).raise_for_status()
        with connect(settings) as db:
            db.execute('INSERT INTO provider_links VALUES (?)', (user['id'],))
            original_hash = db.execute('SELECT password_hash FROM users').fetchone()[0]
            token_digest = db.execute('SELECT digest FROM auth_tokens').fetchone()[0]
            mail_payload = db.execute('SELECT payload FROM mail_outbox').fetchone()[0]
        archive = tmp_path / 'backup.tar.gz'
        backup(settings, archive)
        assert client.get('/api/state').status_code == 200

    with tarfile.open(archive) as snapshot:
        database = snapshot.extractfile('data/lecturevault.sqlite3').read()
    archived = tmp_path / 'archived.sqlite3'
    archived.write_bytes(database)
    with sqlite3.connect(archived) as db:
        for table in ['sessions', 'auth_tokens', 'mail_outbox', 'provider_links', 'course_invites']:
            assert db.execute(f'SELECT count(*) FROM {table}').fetchone()[0] == 0, table
    assert original_hash.encode() not in database
    assert token_digest.encode() not in database
    assert mail_payload.encode() not in database


def test_incomplete_backup_does_not_publish_a_snapshot(tmp_path, monkeypatch):
    settings = settings_at(tmp_path / 'instance')
    initialize(settings)
    target = tmp_path / 'private' / 'snapshot.tar.gz'

    def full_disk(*args, **kwargs):
        raise OSError('Disk full')

    with monkeypatch.context() as patch:
        patch.setattr(tarfile.TarFile, 'add', full_disk)
        with pytest.raises(OSError, match='Disk full'):
            backup(settings, target)
    assert not list(target.parent.iterdir())
    backup(settings, target)
    with pytest.raises(SystemExit, match='already exists'):
        backup(settings, target)


def test_remote_secret_bootstrap_precedes_database_and_preserves_old_key_on_empty_input(tmp_path, monkeypatch, capsys):
    settings = settings_at(tmp_path, stt_provider='openrouter')
    secret = settings.secrets / 'stt' / 'api-key'
    with pytest.raises(SystemExit, match='stt-key'):
        check_config(settings)
    monkeypatch.setattr('backend.manage.getpass', lambda _: 'synthetic-private-key')
    save_secret(secret, 'Test')
    assert secret.stat().st_mode & 0o777 == 0o600
    assert not settings.data.exists()
    with pytest.raises(SystemExit, match='LV_STT_ALLOWED_EMAILS'):
        check_config(settings)
    settings = replace(settings, stt_allowed_emails=frozenset({'owner@example.com'}))
    check_config(settings)
    monkeypatch.setattr('backend.manage.getpass', lambda _: '')
    with pytest.raises(SystemExit, match='Empty secret'):
        save_secret(secret, 'Test')
    assert secret.read_text() == 'synthetic-private-key'
    assert 'synthetic-private-key' not in capsys.readouterr().out


def test_backup_restore_preserves_documents_assets_and_requires_password_recovery(tmp_path):
    source = settings_at(tmp_path / 'source')
    with TestClient(create_app(source), headers=HEADERS) as c:
        author = register(c); cid = course(c); document = note(c, cid, '## Сохранённый текст\n\n$E=mc^2$')
        with connect(source) as db:
            db.execute("""INSERT INTO jobs(id,course_id,created_by,payload,status,created_at)
                       VALUES ('archive',?,?,'{"videoArchive":"queued","archiveSttProvider":"openrouter"}','ready',1)""",
                       (cid, author['id']))
        image = PNG + b'synthetic'
        asset = c.post(f"/api/notes/{document['id']}/assets", files={'file': ('x.png', image, 'image/png')}).json()['url']
        target = tmp_path / 'backups' / 'snapshot.tar.gz'
        backup(source, target)
        assert os.stat(target).st_mode & 0o777 == 0o600
        assert c.get('/api/state').status_code == 200  # Snapshot sanitization did not mutate the live DB.
    destination = settings_at(tmp_path / 'restored')
    restore(destination, target)
    with connect(destination) as db:
        assert db.execute("SELECT json_extract(payload,'$.videoArchive') FROM jobs WHERE id='archive'").fetchone()[0] == 'failed'
    with TestClient(create_app(destination), headers=HEADERS) as c:
        assert c.post('/api/auth/login', json={'email': 'author@example.com', 'password': PASSWORD}).status_code == 401
        c.post('/api/auth/forgot-password', json={'email': 'author@example.com'})
        token = token_for(destination, 'reset')
        c.post('/api/auth/reset-password', json={'token': token, 'password': PASSWORD})
        assert c.post('/api/auth/login', json={'email': 'author@example.com', 'password': PASSWORD}).status_code == 200
        assert c.get(f"/api/notes/{document['id']}").json()['markdown'] == '## Сохранённый текст\n\n$E=mc^2$'
        assert c.get(asset).content == image
    with pytest.raises(SystemExit): restore(destination, target)


def test_restore_rejects_traversal_and_links_without_touching_existing_paths(tmp_path):
    for name, link in [('traversal', False), ('link', True)]:
        archive = tmp_path / (name + '.tar.gz')
        with tarfile.open(archive, 'w:gz') as output:
            info = tarfile.TarInfo('../../escape' if not link else 'data/unsafe')
            if link:
                info.type = tarfile.SYMTYPE; info.linkname = '/etc/passwd'; output.addfile(info)
            else:
                info.size = 1; output.addfile(info, io.BytesIO(b'x'))
        target = settings_at(tmp_path / name)
        with pytest.raises((SystemExit, tarfile.TarError)): restore(target, archive)
        assert not target.data.exists()
    assert not (tmp_path / 'escape').exists()

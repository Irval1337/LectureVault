"""Operator commands. Secrets are read interactively, never from command arguments."""
import argparse
from collections import defaultdict
from contextlib import closing
from datetime import datetime, timezone
from getpass import getpass
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import tarfile
import tempfile

from .config import Settings
from .db import connect, initialize
from .media import BLOB_SUFFIXES, Upload, collect_storage_garbage, materialize_blob, regular_upload


def clear_access(db):
    from .auth import DUMMY_HASH
    for table in ('sessions', 'auth_tokens', 'mail_outbox', 'provider_links', 'rate_limits'):
        db.execute(f'DELETE FROM {table}')
    # Older databases predate invitations and file leases.
    for table in ('invite_exclusions', 'course_invites', 'file_leases'):
        if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)).fetchone():
            db.execute(f'DELETE FROM {table}')
    db.execute('UPDATE users SET password_hash=?', (DUMMY_HASH,))


def verify_assets(db, roots):
    """Check physical blobs once, but validate every reference including old databases."""
    hashes = {}
    has_digest = any(column[1] == 'sha256' for column in db.execute('PRAGMA table_info(assets)'))
    for raw, size, expected in db.execute('SELECT path,size,' + ('sha256' if has_digest else 'NULL') + ' FROM assets'):
        path = Path(relocate(raw, roots))
        if not any(regular_upload(path, target) for _, target in roots) or path.stat().st_size != size:
            raise SystemExit(f'Missing or incomplete attachment: {path.name}')
        if expected and path not in hashes:
            with path.open('rb') as stream:
                hashes[path] = hashlib.file_digest(stream, 'sha256').hexdigest()
        if expected and hashes[path] != expected:
            raise SystemExit(f'Attachment checksum mismatch: {path.name}')


def backup(settings, output):
    """Run with writers stopped. Publish the archive only after closing the gzip stream."""
    output = Path(output)
    if not (settings.data / 'lecturevault.sqlite3').is_file():
        raise SystemExit('No LectureVault storage database found')
    if any(output.resolve().is_relative_to(root.resolve()) for root in (settings.data, settings.jobs)):
        raise SystemExit('Choose a backup directory outside the data and jobs volumes')
    output.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if output.exists():
        raise SystemExit('Output already exists; refusing to overwrite')
    with tempfile.TemporaryDirectory(dir=output.parent) as directory:
        snapshot = Path(directory) / 'lecturevault.sqlite3'
        with closing(sqlite3.connect(settings.data / 'lecturevault.sqlite3')) as source, closing(sqlite3.connect(snapshot)) as target:
            source.backup(target)
            # The archive contains only the main file. Flush WAL and remove old page contents.
            target.execute('PRAGMA journal_mode=DELETE')
            target.execute('PRAGMA secure_delete=ON')
            with target:
                clear_access(target)
            target.execute('VACUUM')
            if target.execute('PRAGMA integrity_check').fetchone()[0] != 'ok':
                raise SystemExit('Invalid backup database')
            verify_assets(target, [(settings.data / 'assets', settings.data / 'assets'), (settings.jobs, settings.jobs)])
        pending = Path(directory) / 'archive.tmp'
        with pending.open('xb') as destination:
            os.fchmod(destination.fileno(), 0o600)
            with tarfile.open(fileobj=destination, mode='w:gz') as archive:
                archive.add(snapshot, arcname='data/lecturevault.sqlite3')
                for path, name in [(settings.data / 'assets', 'data/assets'), (settings.jobs, 'jobs')]:
                    if path.exists():
                        archive.add(path, arcname=name, recursive=True, filter=backup_member(path, name))
                file_sizes = {item.name: item.size for item in archive.getmembers() if item.isfile()}
                manifest = Path(directory) / 'manifest.json'
                manifest.write_text(json.dumps({'version': 2, 'files': file_sizes, 'unpackedBytes': sum(file_sizes.values()), 'createdAt': datetime.now(timezone.utc).isoformat(), 'providersIncluded': False, 'dataRoot': str(settings.data), 'jobsRoot': str(settings.jobs)}))
                if sum(file_sizes.values()) + manifest.stat().st_size > settings.backup_limit:
                    raise SystemExit('Backup exceeds LV_BACKUP_MAX_BYTES. Adjust both backup and restore limits.')
                archive.add(manifest, arcname='manifest.json')
        try:
            os.link(pending, output)
        except FileExistsError:
            raise SystemExit('Output already exists; refusing to overwrite') from None
    print('Backup created. It contains private data: store it on encrypted storage with mode 0600.')


def backup_member(root, archive_root):
    def preserve_file(info):
        if info.islnk():
            # A pending file cleanup can briefly leave a second name for blob bytes.
            file = root / Path(info.name).relative_to(archive_root)
            info.size = file.lstat().st_size
            info.type = tarfile.REGTYPE
            info.linkname = ''
        if not (info.isfile() or info.isdir()):
            raise SystemExit('Storage contains an unsupported link or device')
        return info
    return preserve_file


def unpack_backup(source, root, limit):
    with tarfile.open(source, 'r|gz') as archive:
        for member in archive:
            path = Path(member.name)
            if not path.parts or path.is_absolute() or '..' in path.parts:
                raise SystemExit('Unsafe path in backup')
            if path.parts[0] not in ('data', 'jobs') and path != Path('manifest.json'):
                raise SystemExit('Unexpected path in backup')
            destination = root / path
            if member.isdir():
                destination.mkdir(parents=True, exist_ok=True, mode=0o700)
                continue
            if not member.isfile():
                raise SystemExit('Backup contains unsupported links/devices')
            limit -= member.size
            if member.size < 0 or limit < 0:
                raise SystemExit('Backup exceeds configured storage limit')
            destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            with archive.extractfile(member) as content, destination.open('xb') as copy:
                os.fchmod(copy.fileno(), 0o600)
                shutil.copyfileobj(content, copy)


def restore(settings, source):
    """Unpack only regular files in private staging before touching the empty volumes."""
    if (settings.data.exists() and any(settings.data.iterdir())) or (settings.jobs.exists() and any(settings.jobs.iterdir())):
        raise SystemExit('Restore requires empty volumes; existing data is never overwritten')
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        unpack_backup(source, root, settings.backup_limit)
        metadata = json.loads((root / 'manifest.json').read_text())
        if metadata.get('version') == 2:
            files = {str(f.relative_to(root)): f.stat().st_size for f in root.rglob('*')
                     if f.is_file() and f != root / 'manifest.json'}
            if files != metadata.get('files') or sum(files.values()) != metadata.get('unpackedBytes'):
                raise SystemExit('Incomplete archive or incorrect file sizes')
        elif metadata.get('version') != 1:
            raise SystemExit('Unsupported backup version')
        roots = [(Path(metadata['dataRoot']), settings.data), (Path(metadata['jobsRoot']), settings.jobs)]
        database = root / 'data' / 'lecturevault.sqlite3'
        if not database.is_file():
            raise SystemExit('Missing database in backup')
        with sqlite3.connect(database) as db:
            if db.execute('PRAGMA integrity_check').fetchone()[0] != 'ok':
                raise SystemExit('Invalid database')
            verify_assets(db, [(Path(metadata['dataRoot']) / 'assets', root / 'data/assets'),
                               (Path(metadata['jobsRoot']), root / 'jobs')])
            for asset_id, path in db.execute('SELECT id,path FROM assets').fetchall():
                db.execute('UPDATE assets SET path=? WHERE id=?', (relocate(path, roots), asset_id))
            if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='media_garbage'").fetchone():
                garbage = db.execute('SELECT path FROM media_garbage').fetchall()
                db.execute('DELETE FROM media_garbage')
                db.executemany('INSERT OR IGNORE INTO media_garbage(path) VALUES (?)',
                               [(relocate(path, roots),) for path, in garbage])
            clear_access(db)
            db.execute("UPDATE jobs SET status='failed',error_code='RESTORED',error='Задание восстановлено из резервной копии. Подключите провайдера и повторите.' WHERE status NOT IN ('ready','failed','cancelled')")
            db.execute("""UPDATE jobs SET payload=json_set(payload,'$.videoArchive','failed','$.videoArchiveError',
                       'Восстановлено из копии. Проверьте результат у провайдера перед повторной отправкой.')
                       WHERE json_extract(payload,'$.videoArchive') IN ('queued','processing')""")
        settings.data.mkdir(parents=True, exist_ok=True, mode=0o700)
        settings.jobs.mkdir(parents=True, exist_ok=True, mode=0o700)
        shutil.copytree(root / 'data', settings.data, dirs_exist_ok=True)
        if (root / 'jobs').exists():
            shutil.copytree(root / 'jobs', settings.jobs, dirs_exist_ok=True)
        initialize(settings)
        collect_storage_garbage(settings)
    print('Restore complete. Users must reset passwords by email. Provider profiles must use a new empty volume.')


def relocate(path, roots):
    old = Path(path)
    for source_root, target_root in roots:
        if old.is_relative_to(source_root):
            new = target_root / old.relative_to(source_root)
            if new.resolve().is_relative_to(target_root.resolve()):
                return str(new)
            break
    raise SystemExit('Unsafe asset path in backup')


def deduplicate_storage(settings, dry_run=False):
    """Inspect the files with API and worker stopped. Apply one content group at a time."""
    if not (settings.data / 'lecturevault.sqlite3').is_file():
        raise SystemExit('No LectureVault storage database found')
    with connect(settings) as db:
        rows = db.execute('SELECT DISTINCT mime,path FROM assets ORDER BY mime,path').fetchall()
    groups = defaultdict(list)
    skipped = 0
    for row in rows:
        mime, path = row['mime'], Path(row['path'])
        if mime not in BLOB_SUFFIXES:
            continue
        root = settings.jobs if mime == 'application/pdf' else settings.data / 'assets'
        if not regular_upload(path, root):
            skipped += 1
            continue
        with path.open('rb') as stream:
            digest = hashlib.file_digest(stream, 'sha256').hexdigest()
            size = os.fstat(stream.fileno()).st_size
        groups[(mime, digest, size)].append(path)
    duplicates = sum(len(paths) - 1 for paths in groups.values())
    bytes_saved = sum((len(paths) - 1) * key[2] for key, paths in groups.items())
    if not dry_run:
        initialize(settings)
        for (mime, digest, size), paths in groups.items():
            with connect(settings) as db:
                db.execute('BEGIN IMMEDIATE')
                db.executemany('UPDATE assets SET sha256=?,size=? WHERE mime=? AND path=?',
                               [(digest, size, mime, str(path)) for path in paths])
                item = Upload('', '', mime, str(paths[0]), size, digest)
                materialize_blob(db, settings, item)
        collect_storage_garbage(settings)
    action = 'Dry run' if dry_run else 'Storage deduplicated'
    print(f'{action}. {duplicates} duplicate files ({bytes_saved} bytes), {skipped} missing or unsafe files skipped.')


def save_secret(path, prompt):
    value = getpass(prompt)
    if not value.strip():
        raise SystemExit('Empty secret')
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.NamedTemporaryFile(mode='w', dir=path.parent, delete=False) as secret:
        temporary = Path(secret.name)
        try:
            secret.write(value)
            secret.flush()
            os.fsync(secret.fileno())
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)
    print('Secret saved in the protected volume.')


def require_secret(path, command):
    try:
        if path.is_file() and path.read_text().strip():
            return
    except (OSError, UnicodeError):
        pass
    raise SystemExit(f'Missing or unreadable secret. Run {command} first.')


def check_config(settings):
    if settings.production and settings.smtp_user:
        require_secret(Path(settings.smtp_password_file), 'smtp-password')
    if settings.stt_provider != 'local':
        require_secret(settings.secrets / 'stt' / 'api-key', 'stt-key')
        if not settings.stt_allowed_emails:
            raise SystemExit('Set LV_STT_ALLOWED_EMAILS to the email addresses allowed to use paid transcription.')
    print('Configuration valid:', settings.environment, settings.public_url)


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest='command', required=True)
    sub.add_parser('check-config')
    sub.add_parser('smtp-password')
    sub.add_parser('stt-key')
    sub.add_parser('backup').add_argument('--output', required=True)
    sub.add_parser('restore').add_argument('--input', required=True)
    sub.add_parser('deduplicate-storage', help='Consolidate stored PDFs, images and transcripts while offline').add_argument(
        '--dry-run', action='store_true', help='Report duplicates without changing storage')
    args = parser.parse_args()
    settings = Settings()
    if os.geteuid() == 0:
        raise SystemExit('Run operator commands as the application UID 10001')
    if args.command == 'smtp-password':
        save_secret(settings.secrets / 'auth' / 'smtp-password', 'SMTP password (not echoed): ')
    elif args.command == 'stt-key':
        save_secret(settings.secrets / 'stt' / 'api-key', 'Speech provider API key (not echoed): ')
    elif args.command == 'check-config':
        check_config(settings)
    elif args.command == 'backup':
        backup(settings, args.output)
    elif args.command == 'restore':
        restore(settings, args.input)
    elif args.command == 'deduplicate-storage':
        deduplicate_storage(settings, args.dry_run)


if __name__ == '__main__':
    main()

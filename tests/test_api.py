import hashlib
import json
from pathlib import Path
from io import BytesIO
from urllib.parse import quote
from zipfile import ZipFile

import pytest

from tests.images import PNG
from fastapi.testclient import TestClient

from backend.api import create_app
from backend.config import Settings
from backend.db import connect, now, uid
from backend.mailer import cipher
from backend.worker import claim, run_job, recover_interrupted

PASSWORD = 'A long password for LectureVault tests'
HEADERS = {'X-LectureVault': '1'}


def settings_at(path, **kwargs):
    return Settings(data=path / 'data', jobs=path / 'jobs', secrets=path / 'secrets', environment='test', verify_email=False, mock_seconds=0, **kwargs)


def register(c, name='author', password=PASSWORD):
    r = c.post('/api/auth/register', json={'email': name + '@example.com', 'name': name, 'password': password})
    assert r.status_code == 200, r.text
    return c.get('/api/auth').json()['user']


def login(c, name='author', password=PASSWORD):
    r = c.post('/api/auth/login', json={'email': name + '@example.com', 'password': password})
    assert r.status_code == 200, r.text
    return r.json()['user']


@pytest.fixture
def env(tmp_path):
    settings = settings_at(tmp_path)
    with TestClient(create_app(settings), headers=HEADERS) as c:
        author = register(c); reader = register(c, 'reader'); login(c)
        yield c, settings, author, reader


def course(c, workspace='personal', title='Курс'):
    response = c.post('/api/courses', json={'title': title, 'workspace': workspace})
    assert response.status_code == 201, response.text
    return response.json()['id']


def note(c, course_id, markdown=''):
    response = c.post('/api/notes', json={'courseId': course_id, 'markdown': markdown})
    assert response.status_code == 201, response.text
    return response.json()


def job(c, course_id, source='https://example.com/video', mode='mock', files=None):
    return c.post('/api/jobs', data={'metadata': json.dumps({'courseId': course_id, 'title': 'Видео', 'sourceType': 'file' if files else 'url', 'sourceName': source, 'mode': mode})}, files=files)


def share(c, cid, role='viewer'):
    result = c.post(f'/api/courses/{cid}/members', json={'email': 'reader@example.com', 'role': role})
    assert result.status_code == 200, result.text


def test_new_registered_account_is_empty_and_demo_login_is_gone(tmp_path):
    settings = settings_at(tmp_path)
    with TestClient(create_app(settings), headers=HEADERS) as c:
        assert c.get('/api/auth').json()['user'] is None
        assert c.get('/api/state').status_code == 401
        assert c.post('/api/auth/login', json={'userId': 'alice'}).status_code == 422
        user = register(c)
        assert user['id'] not in ['alice', 'bob'] and len(user['id']) == 36
        assert 'users' not in c.get('/api/auth').json()
        assert c.get('/api/state').json() == {'version': 1, 'courses': [], 'notes': [], 'jobs': [],
                                              'transcriptionProvider': 'local', 'transcriptionAllowed': True}
        n = note(c, course(c))
        assert n['origin'] == 'manual' and n['jobId'] is None and n['markdown'] == ''
        assert c.get('/api/state').json()['jobs'] == []


def test_concurrent_replays_of_one_upload_create_and_charge_one_job(env, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier
    from uuid import uuid4
    from backend import worker
    client, settings, author, _ = env
    cid = course(client)
    key = str(uuid4())
    gate = Barrier(2)

    def provider_status(*_, **kwargs):
        gate.wait(timeout=10)
        return {'providers': [{'id': 'openai', 'connected': True}]}

    monkeypatch.setattr(worker, 'rpc', provider_status)
    content = b'0000ftypmp42lecture'

    def send(data=content):
        return client.post('/api/jobs', headers={'Idempotency-Key': key},
                           data={'metadata': json.dumps({'courseId': cid, 'title': 'Лекция', 'provider': 'openai', 'model': 'test'})},
                           files={'video': ('lecture.mp4', data)})

    with ThreadPoolExecutor(max_workers=2) as pool:
        replies = list(pool.map(send, [content, content]))
    assert all(r.status_code == 201 for r in replies)
    assert replies[0].json() == replies[1].json() == send().json()
    assert send(content[:-1] + b'x').status_code == 409
    with connect(settings) as db:
        assert db.execute('SELECT count(*) FROM jobs').fetchone()[0] == 1
        assert db.execute('SELECT count(*) FROM assets').fetchone()[0] == 1
        assert db.execute('SELECT count(*) FROM job_submissions WHERE user_id=?', (author['id'],)).fetchone()[0] == 1
        limit = hashlib.sha256(('jobs-day:' + author['id']).encode()).hexdigest()
        assert db.execute('SELECT count FROM rate_limits WHERE key=?', (limit,)).fetchone()[0] == 1
    assert len(list(settings.jobs.rglob('*.mp4'))) == 1


def test_password_hashing_login_rotation_logout_and_no_secret_echo(env):
    c, settings, author, _ = env
    with connect(settings) as db:
        encoded = db.execute('SELECT password_hash FROM users WHERE id=?', (author['id'],)).fetchone()[0]
    assert encoded.startswith('$argon2id$') and PASSWORD not in encoded
    old_cookie = c.cookies.get('lv_session')
    r = c.post('/api/auth/login', json={'email': 'author@example.com', 'password': PASSWORD})
    assert 'HttpOnly' in r.headers['set-cookie'] and 'SameSite=strict' in r.headers['set-cookie']
    assert c.cookies.get('lv_session') != old_cookie
    c.post('/api/auth/logout')
    assert c.get('/api/state').status_code == 401
    wrong = c.post('/api/auth/login', json={'email': 'author@example.com', 'password': 'wrong'})
    missing = c.post('/api/auth/login', json={'email': 'missing@example.com', 'password': 'wrong'})
    assert wrong.status_code == missing.status_code == 401 and wrong.json() == missing.json()
    secret = 'Sensitive-password-' * 30
    invalid = c.post('/api/auth/register', json={'email': 'x@example.com', 'name': 'X', 'password': secret})
    assert invalid.status_code == 422 and secret not in invalid.text and 'input' not in invalid.text


def test_csrf_origin_host_and_private_idor(env):
    c, _, _, _ = env
    cid = course(c); n = note(c, cid)
    assert c.post('/api/courses', json={'title': 'No'}, headers={'X-LectureVault': '0'}).status_code == 403
    for origin in ['https://evil.example', 'http://localhost:9999', 'http://localhost.evil.example:5180']:
        assert c.post('/api/courses', json={'title': 'No'}, headers={'Origin': origin}).status_code == 403
    assert c.get('/api/auth', headers={'Host': 'evil.example'}).status_code == 400
    login(c, 'reader')
    assert c.get('/api/state').json()['courses'] == []
    for url in [f"/api/notes/{n['id']}", f"/api/notes/{n['id']}/export", f'/api/courses/{cid}/members']:
        assert c.get(url).status_code == 404
    assert c.patch(f"/api/notes/{n['id']}", json={'title': 'Attack', 'markdown': '', 'revision': 1}).status_code == 404
    assert c.post('/api/notes', json={'courseId': cid}).status_code == 404
    assert c.delete(f'/api/courses/{cid}').status_code == 404


def test_empty_note_rename_conflict_export_metadata_and_restart(env):
    c, settings, _, _ = env
    cid = course(c); n = note(c, cid)
    markdown = '## Заголовок\n\n$$\nx^2\n$$\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n```py\nprint(1)\n```\n\n![Рисунок](/demo-replication.svg)'
    edit = {'title': 'Новое имя', 'markdown': markdown, 'revision': 1}
    response = c.patch(f"/api/notes/{n['id']}", json=edit)
    assert response.status_code == 200 and response.json()['revision'] == 2
    assert c.patch(f"/api/notes/{n['id']}", json=edit).status_code == 409
    assert c.get(f"/api/notes/{n['id']}/export").text == markdown
    metadata = c.get('/api/state').json()['notes'][0]
    assert metadata['markdown'] == '' and not metadata['contentLoaded']
    with TestClient(create_app(settings), headers=HEADERS) as other:
        login(other)
        assert other.get(f"/api/notes/{n['id']}").json()['markdown'] == markdown
    assert c.patch(f"/api/notes/{n['id']}", json={'title': ' ', 'markdown': '', 'revision': 2}).status_code == 422


def test_note_archive_preserves_local_images_and_only_exports_authorized_files(env):
    c, settings, _, _ = env
    shared = course(c, 'shared', 'Схемы')
    share(c, shared)
    private = course(c, title='Личное')
    shared_note = note(c, shared)
    private_note = note(c, private)
    route = f"/api/notes/{shared_note['id']}"
    image = PNG + b'shared image'
    img = c.post(route + '/assets', files={'file': ('моя схема.png', image)}).raise_for_status().json()['url']
    secret = c.post(f"/api/notes/{private_note['id']}/assets",
                    files={'file': ('private.png', PNG + b'private file')}).raise_for_status().json()['url']
    markdown = f'![Схема]({img})\n\n[То же вложение]({img})\n\n[Чужой файл]({secret})'
    c.patch(route, json={'title': 'Схема / теория', 'markdown': markdown, 'revision': 1}).raise_for_status()
    login(c, 'reader')
    assert c.get(f"/api/notes/{private_note['id']}/export?format=zip").status_code == 404
    assert c.get(route + '/export').text == markdown
    result = c.get(route + '/export?format=zip').raise_for_status()
    assert result.headers['content-type'] == 'application/zip'
    with ZipFile(BytesIO(result.content)) as archive:
        title, file = archive.namelist()
        assert title == 'Схема _ теория.md'
        assert file == 'assets/01-моя схема.png' and archive.read(file) == image
        exported = archive.read(title).decode()
        assert exported == markdown.replace(img, quote(file))
    with connect(settings) as db:
        assert db.execute('SELECT count(*) FROM file_leases').fetchone()[0] == 0
        image_path = db.execute('SELECT path FROM assets WHERE id=?', (img.split('/')[-1],)).fetchone()[0]
    Path(image_path).unlink()
    assert c.get(route + '/export?format=zip').status_code == 409
    assert c.get(route + '/export').text == markdown


def test_real_membership_editor_viewer_and_revocation(env):
    c, _, author, reader = env
    cid = course(c, 'shared'); n = note(c, cid)
    login(c, 'reader')
    assert c.get(f"/api/notes/{n['id']}").status_code == 404
    login(c); share(c, cid, 'editor'); login(c, 'reader')
    assert c.patch(f"/api/notes/{n['id']}", json={'title': 'Правка', 'markdown': 'Текст', 'revision': 1}).status_code == 200
    assert c.put(f"/api/courses/{cid}/members/{author['id']}", json={'role': 'viewer'}).status_code == 403
    assert c.delete(f'/api/courses/{cid}').status_code == 403
    login(c)
    assert c.put(f"/api/courses/{cid}/members/{reader['id']}", json={'role': 'viewer'}).status_code == 200
    login(c, 'reader')
    assert c.get(f"/api/notes/{n['id']}").status_code == 200
    assert c.patch(f"/api/notes/{n['id']}", json={'title': 'Denied', 'markdown': '', 'revision': 2}).status_code == 403
    assert c.post('/api/notes', json={'courseId': cid}).status_code == 403
    assert c.delete(f"/api/notes/{n['id']}").status_code == 403
    login(c); c.put(f"/api/courses/{cid}/members/{reader['id']}", json={'role': 'none'}); login(c, 'reader')
    assert c.get(f"/api/notes/{n['id']}").status_code == 404


def test_membership_requires_shared_course_registered_user_and_owner(env):
    c, _, _, _ = env
    personal = course(c, title='Первый курс')
    assert c.post(f'/api/courses/{personal}/members', json={'email': 'reader@example.com'}).status_code == 200
    shared = course(c, 'shared')
    assert c.post(f'/api/courses/{shared}/members', json={'email': 'unknown@example.com'}).status_code == 404
    assert c.post(f'/api/courses/{shared}/members', json={'email': None}).status_code == 422
    assert c.post(f'/api/courses/{shared}/members', json={'email': 'reader@example.com', 'role': 'owner'}).status_code == 422
    share(c, shared)
    assert c.post(f'/api/courses/{shared}/members', json={'email': 'reader@example.com'}).status_code == 409


def test_assets_signatures_quota_acl_and_symlinks(env):
    c, settings, _, _ = env
    n = note(c, course(c)); url = f"/api/notes/{n['id']}/assets"
    assert c.post(url, files={'file': ('x.svg', b'<svg/>', 'image/svg+xml')}).status_code == 422
    assert c.post(url, files={'file': ('x.png', b'not png', 'image/png')}).status_code == 422
    image = PNG + b'synthetic'
    response = c.post(url, files={'file': ('../../x.png', image, 'image/png')})
    assert response.status_code == 201
    asset_url = response.json()['url']; assert c.get(asset_url).content == image
    login(c, 'reader'); assert c.get(asset_url).status_code == 404
    assert c.post(url, files={'file': ('x.png', image, 'image/png')}).status_code == 404
    login(c); settings.user_quota = len(image)
    assert c.post(url, files={'file': ('x.png', image, 'image/png')}).status_code == 201
    assert c.post(url, files={'file': ('x.png', image + b'2', 'image/png')}).status_code == 507
    with connect(settings) as db:
        path = Path(db.execute('SELECT path FROM assets WHERE id=?', (response.json()['id'],)).fetchone()[0])
    path.unlink(); target = settings.data / 'private.png'; target.write_bytes(b'private'); path.symlink_to(target)
    assert c.get(asset_url).status_code == 404


def test_upload_limits_and_real_url_disabled(env):
    c, settings, _, _ = env
    cid = course(c)
    assert job(c, cid, mode='real').status_code == 422
    assert job(c, cid, 'file:///etc/passwd').status_code == 422
    assert job(c, cid, files={'video': ('x.mp4', b'invalid', 'video/mp4')}).status_code == 422
    header = b'\x00\x00\x00\x18ftypmp42' + b'\x00' * 20
    response = job(c, cid, files={'video': ('../../lecture;touch hacked.mp4', header, 'video/mp4')})
    assert response.status_code == 201
    result = c.get('/api/jobs/' + response.json()['id']).json()
    assert result['sourceName'] == 'lecture;touch hacked.mp4' and 'videoPath' not in result
    [video] = (settings.jobs / result['id']).glob('*.mp4')
    assert 'touch' not in video.name and video.read_bytes() == header
    settings.max_video = 10
    assert job(c, cid, files={'video': ('x.mp4', header, 'video/mp4')}).status_code == 413


def test_streamed_body_limit_and_concurrent_upload_budget(env, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event
    from backend import request_limits, worker

    client, settings, _, _ = env
    cid = course(client)
    monkeypatch.setattr(request_limits, 'MIB', 1024)
    settings.max_video, settings.max_pdf = 4096, 32
    document = json.dumps({'courseId': cid, 'title': 'Chunked note', 'markdown': 'a' * 6200}).encode()
    result = client.post('/api/notes', content=iter([document[:3000], document[3000:]]),
                         headers={'content-type': 'application/json'})
    assert result.status_code == 413
    assert not client.get('/api/state').json()['notes']

    parsing_done, finish = Event(), Event()

    def rpc(_settings, _service, endpoint, _body, **_kwargs):
        assert endpoint == '/providers/status'
        parsing_done.set()
        assert finish.wait(10)
        return {'providers': [{'id': 'codex', 'connected': True, 'models': [{'id': 'test'}]}]}

    monkeypatch.setattr(worker, 'rpc', rpc)
    def submit():
        return job(client, cid, mode='real', files={'video': ('lecture.mp4', b'0000ftyp' + b'a' * 4000)})

    with ThreadPoolExecutor(max_workers=1) as pool:
        first = pool.submit(submit)
        try:
            assert parsing_done.wait(10)
            busy = submit()
            assert busy.status_code == 429 and int(busy.headers['Retry-After']) > 0
        finally:
            finish.set()
        assert first.result().status_code == 201
    assert submit().status_code == 201


def test_real_preflight_requires_own_provider_and_mock_is_test_only(env, monkeypatch):
    from backend import worker
    c, settings, _, _ = env
    cid = course(c)
    seen = []
    def fake_rpc(*args, **kwargs):
        seen.append(args[3]); return {'providers': [{'id': 'codex', 'connected': False}]}
    monkeypatch.setattr(worker, 'rpc', fake_rpc)
    header = b'\x00\x00\x00\x18ftypmp42' + b'\x00' * 20
    result = job(c, cid, mode='real', files={'video': ('x.mp4', header, 'video/mp4')})
    assert result.status_code == 422 and result.json()['detail']['field'] == 'provider'
    assert seen[0]['userId'] == c.get('/api/auth').json()['user']['id']
    assert not [path for path in settings.jobs.rglob('*') if path.is_file()]
    settings.environment = 'development'
    assert job(c, cid).status_code == 422


def test_create_note_from_saved_materials_uses_selected_model(env, monkeypatch):
    from backend import worker
    c, settings, _, _ = env
    cid = course(c)
    transcript = 'Начало лекции. ' + ('Учебный материал с примерами. ' * 5000) + 'Последняя тема.'
    calls = []

    def rpc(_settings, _service, endpoint, body, **kwargs):
        calls.append((endpoint, body))
        if endpoint == '/providers/status':
            return {'providers': [{'id': 'openai', 'connected': True, 'models': [
                {'id': 'gemini-flash', 'supportsImages': True, 'efforts': []}]}]}
        if endpoint == '/transcribe':
            return {'text': 'Продолжение следует... ' + transcript}
        if endpoint == '/slides':
            return {'text': '[Слайд 1] Схема', 'pages': 1}
        if endpoint == '/slide-preview':
            return {'jpeg': '/9j/2Q==', 'pages': 1}
        if endpoint == '/generate':
            return {'markdown': '## Последняя тема\n\nНовый конспект.'}
        raise AssertionError(endpoint)

    monkeypatch.setattr(worker, 'rpc', rpc)
    metadata = {'courseId': cid, 'title': 'Лекция', 'provider': 'openai', 'model': 'gemini-flash'}
    video = b'\x00\x00\x00\x18ftypmp42' + b'\x00' * 20
    pdf = b'%PDF-1.7\n%%EOF'
    first = c.post('/api/jobs', data={'metadata': json.dumps(metadata)}, files={'video': ('a.mp4', video),
                  'pdf': ('slides.pdf', pdf)}).raise_for_status().json()['id']
    worker.run_job(settings, worker.claim(settings))
    source = c.get('/api/jobs/' + first).raise_for_status().json()
    assert source['status'] == 'ready'
    metadata.update(title='Другой конспект', reuseJobId=first, length='detailed')
    second = c.post('/api/jobs', data={'metadata': json.dumps(metadata)}).raise_for_status().json()['id']
    worker.run_job(settings, worker.claim(settings))
    result = c.get('/api/jobs/' + second).raise_for_status().json()
    assert result['status'] == 'ready' and result['noteId'] != source['noteId']
    assert result['transcriptAssetId'] == source['transcriptAssetId'] and result['transcriptReused']
    assert result['pdfAssetId'] == source['pdfAssetId']
    route = f"/api/notes/{result['noteId']}"
    slide = f"/api/assets/{result['pdfAssetId']}/slides/1.jpg"
    c.patch(route, json={'title': 'Экспорт', 'markdown': f'![Слайд]({slide})', 'revision': 1}).raise_for_status()
    zipped = c.get(route + '/export?format=zip').raise_for_status()
    with ZipFile(BytesIO(zipped.content)) as archive:
        pdf_name = next(name for name in archive.namelist() if name.endswith('.pdf'))
        assert archive.read(pdf_name) == pdf
        transcript_name = next(name for name in archive.namelist() if name.endswith('.txt'))
        assert archive.read(transcript_name).decode().endswith('Последняя тема.')
        assert archive.read('Экспорт.md').decode() == f'[Слайд]({quote(pdf_name)}#page=1)'
    assert sum(endpoint == '/transcribe' for endpoint, _ in calls) == 1
    generated = [body for endpoint, body in calls if endpoint == '/generate']
    assert all('Продолжение следует' not in body['transcript'] for body in generated)
    assert generated[-1]['model'] == 'gemini-flash' and generated[-1]['transcript'].endswith('Последняя тема.')
    assert len(generated[-1]['transcript']) > 140_000
    assert generated[-1]['slideImages'] == [{'page': 1, 'jpeg': '/9j/2Q=='}]
    login(c, 'reader')
    metadata['courseId'] = course(c)
    assert c.post('/api/jobs', data={'metadata': json.dumps(metadata)}).status_code == 404


def test_legacy_subtitles_are_filtered_on_download_and_in_archives_without_mutating_the_blob(env):
    client, settings, owner, _ = env
    cid = course(client)
    asset_id = uid()
    path = settings.data / 'assets' / (asset_id + '.txt')
    raw = 'Определение Продолжение следует... функции.\nПродолжение следует…\nПример.'.encode()
    cleaned = 'Определение функции.\nПример.'.encode()
    path.write_bytes(raw)
    with connect(settings) as db:
        db.execute("""INSERT INTO assets(id,course_id,name,mime,path,size,sha256,transcript_language,created_by)
            VALUES (?,?,'lecture.txt','text/plain',?,?,?,'ru',?)""",
                   (asset_id, cid, str(path), len(raw), hashlib.sha256(raw).hexdigest(), owner['id']))
    url = '/api/assets/' + asset_id
    document = note(client, cid, f'[Расшифровка]({url})')
    assert client.get(url).raise_for_status().content == cleaned
    assert client.get(url, headers={'Range': 'bytes=0-9'}).content == cleaned[:10]
    archive = client.get('/api/notes/' + document['id'] + '/export?format=zip').raise_for_status()
    with ZipFile(BytesIO(archive.content)) as zipped:
        assert zipped.read('assets/01-lecture.txt') == cleaned
    assert path.read_bytes() == raw
    login(client, 'reader')
    assert client.get(url).status_code == 404


def test_editor_storage_limit_applies_to_new_owner_bytes(env):
    c, settings, _, _ = env
    cid = course(c, 'shared')
    share(c, cid, 'editor')
    document = note(c, cid)
    url = '/api/notes/' + document['id'] + '/assets'
    png = PNG + b'image'
    assert c.put('/api/storage/editor-limit', json={'percent': 0}).status_code == 200
    c.post(url, files={'file': ('owner.png', png)}).raise_for_status()
    login(c, 'reader')
    assert c.post(url, files={'file': ('same.png', png)}).status_code == 201
    assert c.post(url, files={'file': ('new.png', png + b'2')}).status_code == 507
    login(c)
    usage = c.get('/api/storage').raise_for_status().json()
    assert usage['used'] == len(png) and usage['editorUsed'] == 0
    assert len(usage['groups']) == 1 and len(usage['groups'][0]) == 2


def test_cli_job_leaves_other_accounts_a_worker_slot(env):
    from backend.db import uid
    c, settings, author, reader = env
    cid = course(c, 'shared')
    share(c, cid, 'editor')
    active, same_sender, other_sender = uid(), uid(), uid()
    with connect(settings) as db:
        db.executemany('INSERT INTO jobs(id,course_id,created_by,payload,status,created_at) VALUES (?,?,?,?,?,?)', [
            (active, cid, author['id'], '{"mode":"real","provider":"codex"}', 'generating', 1),
            (same_sender, cid, author['id'], '{"mode":"real","provider":"openai"}', 'queued', 2),
            (other_sender, cid, reader['id'], '{"mode":"real","provider":"openai"}', 'queued', 3),
        ])
    assert claim(settings)['id'] == other_sender
    with connect(settings) as db:
        db.execute("UPDATE jobs SET status='ready' WHERE id=?", (active,))
        db.execute("UPDATE jobs SET status='generating' WHERE id=?", (other_sender,))
    assert claim(settings)['id'] == same_sender


def test_four_sources_are_transcribed_while_one_cli_note_is_generating(env, monkeypatch):
    from backend import worker
    c, settings, _, _ = env
    cid = course(c)

    def fake_rpc(_settings, _service, endpoint, body, **_kwargs):
        if endpoint == '/providers/status':
            return {'providers': [{'id': 'codex', 'connected': True, 'models': [{'id': 'codex-fixture', 'efforts': []}]}]}
        if endpoint == '/transcribe':
            return {'text': 'Учебная расшифровка ' + body['jobId']}
        assert endpoint == '/generate'
        return {'markdown': '## Результат\n\n' + body['transcript']}

    monkeypatch.setattr(worker, 'rpc', fake_rpc)
    ids = [job(c, cid, mode='real', files={'video': ('video.mp4', b'0000ftypmp42' + bytes([i]))})
           .raise_for_status().json()['id'] for i in range(4)]
    worker.run_recognition(settings, claim(settings, 'speech'))
    first = claim(settings, 'generation')
    assert first['id'] == ids[0]
    worker.set_stage(settings, first['id'], 'generating')
    for other in ids[1:]:
        next_source = claim(settings, 'speech')
        assert next_source['id'] == other
        worker.run_recognition(settings, next_source)
        queued = c.get('/api/jobs/' + other).raise_for_status().json()
        assert queued['status'] == 'waiting_generation' and queued['transcriptAssetId']
        assert claim(settings, 'generation') is None
    worker.run_job(settings, first)
    assert c.get('/api/jobs/' + ids[0]).json()['status'] == 'ready'
    assert not c.get('/api/jobs/' + ids[0]).json().get('transcriptReused')
    c.post('/api/jobs/' + ids[1] + '/cancel').raise_for_status()
    assert claim(settings, 'generation')['id'] == ids[2]


def test_queue_cancel_retry_interruption_and_no_duplicates(env):
    c, settings, _, _ = env
    cid = course(c)
    first = job(c, cid, 'https://error.example/lecture').json()['id']
    second = job(c, cid).json()['id']
    assert c.post(f'/api/jobs/{second}/cancel').status_code == 200
    assert c.post(f'/api/jobs/{second}/cancel').status_code == 409
    run_job(settings, claim(settings)); assert c.get(f'/api/jobs/{first}').json()['status'] == 'failed'
    c.post(f'/api/jobs/{first}/retry'); claim(settings); recover_interrupted(settings)
    assert c.get(f'/api/jobs/{first}').json()['errorCode'] == 'INTERRUPTED'
    c.post(f'/api/jobs/{first}/retry'); row = claim(settings); run_job(settings, row); run_job(settings, row)
    assert c.get(f'/api/jobs/{first}').json()['status'] == 'ready'
    assert len(c.get('/api/state').json()['notes']) == 1
    assert claim(settings) is None


def test_shared_job_controls_only_submitters_provider(env):
    c, settings, _, _ = env
    cid = course(c, 'shared'); share(c, cid, 'editor')
    jid = job(c, cid, 'https://error.example/lecture').json()['id']
    login(c, 'reader'); assert c.get('/api/jobs/' + jid).status_code == 200
    assert c.post(f'/api/jobs/{jid}/cancel').status_code == 403
    run_job(settings, claim(settings))
    assert c.post(f'/api/jobs/{jid}/retry').status_code == 403


def test_explicit_import_is_private_validated_idempotent_and_preserves_text(env):
    c, _, _, _ = env
    payload = {'courses': [{'id': 'old', 'title': 'Старый курс', 'workspace': 'shared'}], 'notes': [{'courseId': 'old', 'title': 'Текст', 'markdown': '## Текст\n\n$E=mc^2$'}]}
    assert c.post('/api/import', json=payload).json()['imported'] == 1
    assert c.post('/api/import', json={**payload, 'readerTheme': 'dark'}).json()['imported'] == 0
    n = c.get('/api/state').json()['notes'][0]
    assert c.get('/api/notes/' + n['id']).json()['markdown'] == payload['notes'][0]['markdown']
    before = c.get('/api/state').json()
    for data in [{'courses': [None]}, {'courses': [{'id': [], 'title': 'Bad'}]}, {'courses': [{'id': 'x', 'title': ' '}]}]:
        assert c.post('/api/import', json=data).status_code == 422
    assert c.get('/api/state').json() == before
    login(c, 'reader'); assert c.get('/api/notes/' + n['id']).status_code == 404


def test_markdown_file_import_respects_category_permissions_and_preserves_source(env):
    c, _, _, reader = env
    cid = course(c, 'shared'); share(c, cid)
    c.post(f'/api/courses/{cid}/folders', json={'name': 'Семинары'}).raise_for_status()
    source = '\ufeff# Доказательство\r\n\r\n$$E=mc^2$$\r\n'
    document = {'title': 'Доказательство', 'markdown': source}
    payload = {'courseId': cid, 'category': 'Семинары', 'documents': [document, document]}
    endpoint = '/api/notes/import-markdown'
    assert c.post(endpoint, json={**payload, 'category': 'Удалённая'}).status_code == 404
    login(c, 'reader')
    assert c.post(endpoint, json=payload).status_code == 403
    login(c)
    c.put(f'/api/courses/{cid}/members/{reader["id"]}', json={'role': 'editor'}).raise_for_status()
    login(c, 'reader')
    result = c.post(endpoint, json=payload).raise_for_status().json()['documents']
    assert [row['status'] for row in result] == ['imported', 'existing']
    assert result[0]['id'] == result[1]['id']
    note_url = '/api/notes/' + result[0]['id']
    assert c.get(note_url + '/export').content == source.encode('utf-8')
    assert c.get(note_url).json()['createdBy'] == reader['id']
    assert c.post(endpoint, json=payload).raise_for_status().json()['documents'][0]['status'] == 'existing'
    assert c.post(endpoint, json={**payload, 'documents': [dict(title='Другое название', markdown=source),
                                                          dict(title='Пусто', markdown='\n ')]}).status_code == 422
    assert len(c.get('/api/state').json()['notes']) == 1
    same_title = c.post(endpoint, json={**payload, 'documents': [{**document, 'markdown': '# Новое содержание'}]}).raise_for_status()
    assert same_title.json()['documents'][0]['status'] == 'imported'


def test_note_course_and_account_deletion_preserves_other_users_data(env):
    c, settings, _, _ = env
    cid = course(c); n = note(c, cid)
    assert c.delete('/api/notes/' + n['id']).status_code == 200
    assert c.get('/api/notes/' + n['id']).status_code == 404
    note(c, cid); assert c.delete('/api/courses/' + cid).status_code == 200
    shared = course(c, 'shared', 'Общий'); share(c, shared, 'editor')
    login(c, 'reader'); personal = course(c); private_note = note(c, personal)
    login(c); own_note = note(c, shared)
    assert c.request('DELETE', '/api/account', json={'password': 'wrong'}).status_code == 401
    assert c.request('DELETE', '/api/account', json={'password': PASSWORD}).status_code == 200
    assert c.get('/api/state').status_code == 401
    login(c, 'reader'); assert c.get('/api/notes/' + private_note['id']).status_code == 200
    assert c.get('/api/notes/' + own_note['id']).status_code == 404


def test_account_deletion_needs_provider_purge_only_when_connected(env, monkeypatch):
    from backend import worker
    c, settings, author, _ = env
    with connect(settings) as db: db.execute('INSERT INTO provider_links VALUES (?)', (author['id'],))
    def unavailable(*args, **kwargs): raise worker.JobError('UNAVAILABLE', 'Unavailable')
    monkeypatch.setattr(worker, 'rpc', unavailable)
    assert c.request('DELETE', '/api/account', json={'password': PASSWORD}).status_code == 503
    assert c.get('/api/auth').json()['user']['id'] == author['id']
    seen = []
    monkeypatch.setattr(worker, 'rpc', lambda *args, **kwargs: seen.append(args) or {'ok': True})
    assert c.request('DELETE', '/api/account', json={'password': PASSWORD}).status_code == 200
    assert seen[0][2] == '/profiles/purge' and seen[0][3] == {'userId': author['id']}


def test_provider_identity_is_server_owned_and_reauth_required(env, monkeypatch):
    from backend import worker
    c, settings, author, reader = env
    seen = []
    monkeypatch.setattr(worker, 'rpc', lambda *args, **kwargs: seen.append(args[3]) or {'status': 'starting'})
    assert c.post('/api/providers/codex/connect', json={'userId': reader['id']}).status_code == 200
    assert seen[0]['userId'] == author['id']
    with connect(settings) as db: db.execute('UPDATE sessions SET created_at=?', (now() - 16 * 60_000,))
    assert c.post('/api/providers/codex/connect', json={}).status_code == 428
    assert c.post('/api/auth/reauth', json={'password': PASSWORD}).status_code == 200
    assert c.post('/api/providers/codex/connect', json={}).status_code == 200


@pytest.mark.parametrize('when', ['queued', 'transcribing', 'generating'])
def test_revoked_editor_job_stops_before_next_stage(env, monkeypatch, when):
    from backend import worker
    c, settings, _, reader = env
    cid = course(c, 'shared')
    share(c, cid, 'editor')
    login(c, 'reader')
    calls = []
    def revoke():
        c.put(f"/api/courses/{cid}/members/{reader['id']}", json={'role': 'viewer'}).raise_for_status()
    def rpc(_settings, _service, endpoint, _body, **kwargs):
        calls.append(endpoint)
        if endpoint == '/providers/status':
            return {'providers': [{'id': 'openai', 'connected': True}]}
        if endpoint == '/transcribe':
            if when == 'transcribing':
                revoke()
            return {'text': 'synthetic transcript'}
        assert endpoint == '/generate' and _body['provider'] == 'openai' and _body['userId'] == reader['id']
        if when == 'generating':
            revoke()
        return {'markdown': '## Result'}
    monkeypatch.setattr(worker, 'rpc', rpc)
    metadata = {'courseId': cid, 'title': 'Test', 'provider': 'openai', 'model': 'gpt-6.1-terra'}
    response = c.post('/api/jobs', data={'metadata': json.dumps(metadata)}, files={'video': ('demo.mp4', b'0000ftypmp42', 'video/mp4')})
    response.raise_for_status()
    login(c)
    if when == 'queued':
        revoke()
    row = claim(settings)
    if row:
        worker.run_job(settings, row)
    data = c.get('/api/jobs/' + response.json()['id']).json()
    assert data['status'] in ('failed', 'cancelled') and not data['noteId']
    assert ('/transcribe' in calls) == (when != 'queued')
    assert ('/generate' in calls) == (when == 'generating')


def test_openai_job_produces_a_single_editable_exportable_note(env, monkeypatch):
    import httpx
    from backend import worker
    from runner import provider
    c, settings, author, _ = env
    cid = course(c)
    profiles = settings.data.parent / 'test-profiles'
    profiles.mkdir()
    monkeypatch.setattr(provider, 'PROFILES', profiles)
    markdown = '## Определение\n\nДанные из речи и слайдов.'
    calls = []
    def completion(url, **kwargs):
        assert url == 'https://api.openai.com/v1/responses'
        prompt = json.loads(kwargs['json']['input'])
        assert (prompt['transcript'], prompt['slides']) == ('Речь из видеофайла.', 'Текст слайда.')
        calls.append(url)
        return httpx.Response(200, json={'status': 'completed', 'output': [{'type': 'message', 'role': 'assistant', 'content': [{'type': 'output_text', 'text': markdown}]}]})
    def rpc(_settings, service, endpoint, body, **kwargs):
        if endpoint in ('/transcribe', '/slides'):
            assert service == settings.media_url
            return {'text': 'Речь из видеофайла.' if endpoint == '/transcribe' else 'Текст слайда.'}
        assert service == settings.providers_url and body['userId'] == author['id']
        if endpoint == '/providers/key':
            return provider.save_key(provider.ApiKey(**body))
        if endpoint == '/providers/status':
            return {'providers': [{'id': 'openai', 'connected': provider.connected(body['userId'], 'openai')}]}
        assert endpoint == '/generate'
        return provider.generate(provider.GenerateInput(**body))
    monkeypatch.setattr(worker, 'rpc', rpc)
    monkeypatch.setattr(httpx, 'post', completion)
    c.post('/api/providers/openai/key', json={'apiKey': 'sk-proj-synthetic-' + 'x' * 32}).raise_for_status()
    response = c.post('/api/jobs', data={'metadata': json.dumps({'courseId': cid, 'title': 'Лекция', 'provider': 'openai', 'model': 'gpt-6.1-terra'})}, files={'video': ('source.mp4', b'0000ftypmp42'), 'pdf': ('slides.pdf', b'%PDF-1.4')})
    response.raise_for_status()
    row = claim(settings)
    run_job(settings, row)
    run_job(settings, row)
    assert len(calls) == 1
    job = c.get('/api/jobs/' + response.json()['id']).json()
    assert job['status'] == 'ready'
    path = '/api/notes/' + job['noteId']
    note = c.get(path).json()
    assert note['origin'] == 'generated' and not note['isMock']
    assert note['markdown'] == markdown == c.get(path + '/export').text
    c.patch(path, json={'revision': note['revision'], 'title': 'Моя версия', 'markdown': markdown + ' Правка.'}).raise_for_status()


def test_invalid_job_does_not_consume_daily_job_quota(env):
    import hashlib
    c, settings, author, _ = env
    cid = course(c)
    assert job(c, cid, source='invalid').status_code == 422
    assert job(c, cid).status_code == 201
    digest = hashlib.sha256(('jobs-day:' + author['id']).encode()).hexdigest()
    with connect(settings) as db:
        assert db.execute('SELECT count FROM rate_limits WHERE key=?', (digest,)).fetchone()[0] == 1
        db.execute("UPDATE jobs SET status='failed' WHERE created_by=?", (author['id'],))
        db.execute('UPDATE rate_limits SET count=30 WHERE key=?', (digest,))
        job_id = db.execute('SELECT id FROM jobs WHERE created_by=?', (author['id'],)).fetchone()[0]
    assert c.post('/api/jobs/' + job_id + '/retry').status_code == 429
    assert c.get('/api/jobs/' + job_id).json()['attempt'] == 0


def test_invite_is_private_single_use_revocable_and_expires(env):
    c, settings, _, _ = env
    cid = course(c)
    route = f'/api/courses/{cid}/invite'
    token = c.post(route, json={'role':'viewer'}).json()
    login(c, 'reader')
    assert c.get(f'/api/courses/{cid}/members').status_code == 404
    assert c.post(route, json={'role':'editor'}).status_code in (403, 404)
    assert c.post('/api/invitations/preview', json=token).json()['role'] == 'viewer'
    login(c)
    assert c.delete(route).is_success
    assert c.post('/api/invitations/accept', json=token).status_code == 404
    token = c.post(route, json={'role':'editor'}).json()
    with connect(settings) as db:
        db.execute('UPDATE course_invites SET expires=0')
    assert c.post('/api/invitations/accept', json=token).status_code == 404
    token = c.post(route, json={'role':'viewer'}).json()
    login(c, 'reader')
    assert c.post('/api/invitations/accept', json=token).json()['id'] == cid
    assert c.post('/api/invitations/accept', json=token).status_code == 404
    assert c.post('/api/notes', json={'courseId':cid}).status_code == 403


def test_category_and_icon_follow_course_access_and_preserve_markdown(env):
    c, _, _, _ = env
    cid = course(c, 'shared')
    original = note(c, cid)
    path = f"/api/notes/{original['id']}/category"
    icon = f"/api/courses/{cid}/icon"
    assert c.put(icon, json={'icon': 'math'}).status_code == 200
    share(c, cid, 'viewer')
    login(c, 'reader')
    assert c.put(path, json={'path': 'Алгебра'}).status_code == 403
    assert c.put(icon, json={'icon': 'music'}).status_code == 403
    login(c)
    for invalid in ('A//B', 'A/..', 'x/' * 7 + 'x'):
        assert c.put(path, json={'path': invalid}).status_code == 422
    assert c.put(path, json={'path': ' Алгебра / Группы '}).status_code == 200
    login(c, 'reader')
    state = c.get('/api/state').json()
    assert state['notes'][0]['category'] == 'Алгебра/Группы'
    assert state['courses'][0]['icon'] == 'math'
    current = c.get(f"/api/notes/{original['id']}").json()
    assert current['revision'] == original['revision']
    assert current['markdown'] == original['markdown']
    login(c)
    assert c.put(path, json={'path': ''}).status_code == 200
    assert c.get('/api/state').json()['notes'][0]['category'] == ''


def confirm_note_move(c, route, payload):
    warning = c.put(route, json=payload)
    assert warning.status_code == 409 and warning.json()['detail']['code'] == 'NOTE_ACCESS_CHANGE'
    c.put(route, json={**payload, 'confirmation': warning.json()['detail']['confirmation']}).raise_for_status()


def test_move_note_between_courses_preserves_shared_assets_and_versions(env):
    c, settings, _, _ = env
    source = course(c, 'shared', 'Исходная категория')
    destination = course(c, title='Личная категория')
    share(c, source)
    c.post(f'/api/courses/{destination}/folders', json={'name': 'Архив'}).raise_for_status()
    moved = note(c, source)
    route = '/api/notes/' + moved['id']
    image = PNG + b'shared image'
    old_url = c.post(route + '/assets', files={'file': ('image.png', image)}).raise_for_status().json()['url']
    link = f'![Схема]({old_url})'
    other = note(c, source, link)
    first = c.patch(route, json={'title': 'История', 'markdown': link, 'revision': moved['revision']}).raise_for_status().json()
    latest = c.patch(route, json={'title': 'История', 'markdown': link + '\n\nИзменено.', 'revision': first['revision']}).raise_for_status().json()

    confirm_note_move(c, route + '/category', {'courseId': destination, 'path': 'Архив', 'existingOnly': True})
    result = c.get(route).raise_for_status().json()
    assert result['courseId'] == destination and result['revision'] > latest['revision']
    assert next(n for n in c.get('/api/state').json()['notes'] if n['id'] == moved['id'])['category'] == 'Архив'
    new_url = result['markdown'].split('(')[1].split(')')[0]
    assert new_url != old_url and c.get(new_url).content == image
    assert c.get(f'{route}/revisions/{first["revision"]}').json()['markdown'] == f'![Схема]({new_url})'
    restored = c.post(f'{route}/revisions/{first["revision"]}/restore',
                      json={'revision': result['revision']}).raise_for_status().json()
    assert restored['markdown'] == f'![Схема]({new_url})'
    with connect(settings) as db:
        assert db.execute('SELECT count(DISTINCT path),count(*) FROM assets').fetchone()[:] == (1, 2)
    login(c, 'reader')
    assert c.get(route).status_code == 404
    assert c.get(new_url).status_code == 404
    assert c.get('/api/notes/' + other['id']).json()['markdown'] == link
    assert c.get(old_url).content == image


def test_move_to_another_course_requires_rights_on_both_sides(env):
    c, _, _, _ = env
    source = course(c, 'shared', 'Общая категория')
    owner_note = note(c, source)
    share(c, source, 'editor')
    login(c, 'reader')
    own_note = note(c, source)
    private = course(c, title='Личная категория редактора')
    assert c.put(f'/api/notes/{owner_note["id"]}/category', json={'courseId': private, 'path': ''}).status_code == 403
    assert c.put(f'/api/notes/{own_note["id"]}/category', json={'courseId': private, 'path': 'Нет такой папки'}).status_code == 404
    confirm_note_move(c, f'/api/notes/{own_note["id"]}/category', {'courseId': private, 'path': ''})
    login(c)
    assert c.get(f'/api/notes/{own_note["id"]}').status_code == 404
    assert c.put(f'/api/notes/{owner_note["id"]}/category', json={'courseId': private, 'path': ''}).status_code == 404


def test_move_root_under_another_category_keeps_files_and_queue(env):
    c, settings, _, _ = env
    source = course(c, title='Алгебра')
    target = course(c, title='Математика')
    for root, name in [(source, 'Лекции'), (target, 'Архив')]:
        c.post(f'/api/courses/{root}/folders', json={'name': name}).raise_for_status()
    c.put(f'/api/courses/{source}/icon', json={'icon': 'math'}).raise_for_status()
    c.put(f'/api/courses/{source}/icon', json={'path': 'Лекции', 'icon': 'book'}).raise_for_status()
    overview = note(c, source)
    note_url = f"/api/notes/{overview['id']}"
    image = PNG + b'image in root'
    file_url = c.post(note_url + '/assets', files={'file': ('root.png', image)}).raise_for_status().json()['url']
    markdown = f'![Схема]({file_url})'
    c.patch(note_url, json={'title': 'Обзор', 'markdown': markdown, 'revision': overview['revision']}).raise_for_status()
    payload = {'courseId': source, 'category': 'Лекции', 'mode': 'mock', 'title': 'Запись',
               'sourceType': 'url', 'sourceName': 'https://example.com/video'}
    c.post('/api/jobs', data={'metadata': json.dumps(payload)}).raise_for_status()

    move_url = f'/api/courses/{source}/location'
    assert c.put(move_url, json={'courseId': source, 'parent': 'Лекции'}).status_code == 422
    destination = {'courseId': target, 'parent': 'Архив'}
    result = c.put(move_url, json=destination).raise_for_status().json()
    assert result == {'courseId': target, 'path': 'Архив/Алгебра'}
    run_job(settings, claim(settings))
    state = c.get('/api/state').json()
    assert [row['id'] for row in state['courses']] == [target]
    assert state['courses'][0]['folderIcons'] == {'Архив/Алгебра': 'math', 'Архив/Алгебра/Лекции': 'book'}
    assert {row['category'] for row in state['notes']} == {'Архив/Алгебра', 'Архив/Алгебра/Лекции'}
    assert state['jobs'][0]['courseId'] == target and state['jobs'][0]['category'] == 'Архив/Алгебра/Лекции'
    assert c.get(note_url).json()['markdown'] == markdown
    assert c.get(file_url).content == image
    with connect(settings) as db:
        assert list(db.execute('PRAGMA foreign_key_check')) == []
        assert db.execute('SELECT course_id FROM assets').fetchone()[0] == target


def test_move_branch_checks_access_and_shares_one_physical_attachment(env):
    c, settings, _, reader = env
    source = course(c, 'shared', 'Темы')
    target = course(c, title='Личное')
    branch = 'Темы_1%'
    for name, parent in [(branch, ''), ('Задачи', branch), ('Другое', '')]:
        c.post(f'/api/courses/{source}/folders', json={'name': name, 'parent': parent}).raise_for_status()
    share(c, source, 'editor')
    moved = c.post('/api/notes', json={'courseId': source, 'category': branch + '/Задачи'}).raise_for_status().json()
    route = f"/api/notes/{moved['id']}"
    image = PNG + b'shared in branch'
    old_url = c.post(route + '/assets', files={'file': ('scheme.png', image)}).raise_for_status().json()['url']
    link = f'![Схема]({old_url})'
    stationary = note(c, source, link)
    inside = c.post('/api/notes', json={'courseId': source, 'category': branch, 'markdown': link}).raise_for_status().json()
    first = c.patch(route, json={'title': 'История', 'markdown': link, 'revision': moved['revision']}).raise_for_status().json()
    c.patch(route, json={'title': 'История', 'markdown': link + '\n\nГотово', 'revision': first['revision']}).raise_for_status()
    move_url = f'/api/courses/{source}/location'
    destination = {'path': branch, 'courseId': target}
    login(c, 'reader')
    assert c.put(move_url, json=destination).status_code == 403
    login(c)
    assert c.put(move_url, json={**destination, 'courseId': source, 'parent': branch + '/Задачи'}).status_code == 422
    payload = {'courseId': source, 'category': branch, 'mode': 'mock', 'title': 'Запись',
               'sourceType': 'url', 'sourceName': 'https://example.com/video'}
    c.post('/api/jobs', data={'metadata': json.dumps(payload)}).raise_for_status()
    running = claim(settings)
    assert c.put(move_url, json=destination).status_code == 409
    same_root = c.put(move_url, json={**destination, 'courseId': source, 'parent': 'Другое'}).raise_for_status().json()
    run_job(settings, running)
    destination['path'] = same_root['path']
    confirmation = c.put(move_url, json=destination)
    assert confirmation.status_code == 409 and confirmation.json()['detail']['code'] == 'CATEGORY_ACCESS_CHANGE'
    token = confirmation.json()['detail']['confirmation']
    c.put(f"/api/courses/{source}/members/{reader['id']}", json={'role': 'viewer'}).raise_for_status()
    assert c.put(move_url, json={**destination, 'confirmation': token}).status_code == 409
    confirmation = c.put(move_url, json=destination).json()['detail']['confirmation']
    c.put(move_url, json={**destination, 'confirmation': confirmation}).raise_for_status()
    target_notes = [row for row in c.get('/api/state').json()['notes'] if row['courseId'] == target]
    assert {row['category'] for row in target_notes} == {branch, branch + '/Задачи'}
    target_link = c.get(f"/api/notes/{inside['id']}").json()['markdown']
    new_url = target_link.removeprefix('![Схема](').removesuffix(')')
    assert new_url != old_url and c.get(new_url).content == image
    assert c.get(route).json()['markdown'] == target_link + '\n\nГотово'
    assert c.get(f'{route}/revisions/{first["revision"]}').json()['markdown'] == target_link
    with connect(settings) as db:
        assert db.execute('SELECT count(DISTINCT path),count(*) FROM assets').fetchone()[:] == (1, 2)
    login(c, 'reader')
    assert c.get(new_url).status_code == c.get(route).status_code == 404
    assert c.get(old_url).content == image
    assert c.get(f"/api/notes/{stationary['id']}").json()['markdown'] == link


def test_promote_category_preserves_nested_notes_job_icon_and_access(env):
    c, settings, _, _ = env
    source = course(c, 'shared', 'Дисциплины')
    share(c, source, 'editor')
    for name, parent in [('Методы', ''), ('Семинары', 'Методы')]:
        c.post(f'/api/courses/{source}/folders', json={'name': name, 'parent': parent}).raise_for_status()
    c.put(f'/api/courses/{source}/icon', json={'path': 'Методы', 'icon': 'math'}).raise_for_status()
    moved_note = c.post('/api/notes', json={'courseId': source, 'category': 'Методы', 'title': 'Введение'}).raise_for_status().json()
    login(c, 'reader')
    payload = {'courseId': source, 'category': 'Методы/Семинары', 'mode': 'mock', 'title': 'Запись',
               'sourceType': 'url', 'sourceName': 'https://example.com/video'}
    c.post('/api/jobs', data={'metadata': json.dumps(payload)}).raise_for_status()
    url, body = f'/api/courses/{source}/location', {'courseId': None, 'path': 'Методы'}
    assert c.put(url, json=body).status_code == 403
    login(c)
    duplicate = course(c, title='МЕТОДЫ')
    assert c.put(url, json=body).status_code == 409
    c.delete(f'/api/courses/{duplicate}').raise_for_status()
    result = c.put(url, json=body).raise_for_status().json()
    assert result['path'] == ''
    run_job(settings, claim(settings))
    login(c, 'reader')
    state = c.get('/api/state').json()
    promoted = next(row for row in state['courses'] if row['id'] == result['courseId'])
    assert promoted['title'] == 'Методы' and promoted['role'] == 'editor' and promoted['icon'] == 'math'
    assert promoted['folders'] == ['Семинары']
    assert {row['category'] for row in state['notes'] if row['courseId'] == promoted['id']} == {'', 'Семинары'}
    assert c.get(f"/api/notes/{moved_note['id']}").json()['courseId'] == promoted['id']
    assert state['jobs'][0]['courseId'] == promoted['id'] and state['jobs'][0]['category'] == 'Семинары'


def test_empty_subcategories_permissions_and_generated_note_destination(env):
    c, settings, _, _ = env
    root = course(c, 'shared')
    folders = f'/api/courses/{root}/folders'
    assert c.post(folders, json={'name': 'Анализ'}).status_code == 201
    assert c.post(folders, json={'name': 'Лекции', 'parent': 'Анализ'}).status_code == 201
    assert c.post(folders, json={'name': 'Лекции', 'parent': 'Анализ'}).status_code == 409
    assert c.post(folders, json={'name': 'Лекции', 'parent': 'Другое'}).status_code == 404
    assert c.post(folders, json={'name': 'A/B'}).status_code == 422
    share(c, root, 'viewer')
    login(c, 'reader')
    assert c.get('/api/state').json()['courses'][0]['folders'] == ['Анализ', 'Анализ/Лекции']
    assert c.post(folders, json={'name': 'Тест'}).status_code == 403
    login(c)
    payload = {'courseId': root, 'category': 'Анализ/Лекции', 'mode': 'mock', 'title': 'Предел', 'sourceType': 'url', 'sourceName': 'https://example.com/video'}
    assert c.post('/api/jobs', data={'metadata': json.dumps(payload)}).status_code == 201
    run_job(settings, claim(settings))
    assert c.get('/api/state').json()['notes'][0]['category'] == 'Анализ/Лекции'


def test_category_rename_and_lift_preserve_contents_permissions_and_running_job(env):
    c, settings, _, reader = env
    root = course(c, 'shared', 'Технологии')
    folders = f'/api/courses/{root}/folders'
    icon = f'/api/courses/{root}/icon'
    for parent, name in [('', 'A%'), ('A%', 'A%'), ('', 'A_')]:
        c.post(folders, json={'name': name, 'parent': parent}).raise_for_status()
    child = 'A%/A%'
    c.put(icon, json={'path': child, 'icon': 'code'}).raise_for_status()
    original = note(c, root, '## Язык\n\n`SELECT 1`')
    item = f"/api/notes/{original['id']}"
    c.put(item + '/category', json={'path': child, 'existingOnly': True}).raise_for_status()
    body = {'courseId': root, 'category': child, 'mode': 'mock', 'title': 'План', 'sourceType': 'url', 'sourceName': 'https://example.com/video'}
    c.post('/api/jobs', data={'metadata': json.dumps(body)}).raise_for_status()
    running = claim(settings)
    rename = {'path': 'A%', 'operation': 'rename', 'name': 'Раздел'}
    share(c, root)
    for role in ('viewer', 'editor'):
        c.put(f"/api/courses/{root}/members/{reader['id']}", json={'role': role}).raise_for_status()
        login(c, 'reader')
        assert c.patch(folders, json=rename).status_code == 403
        assert c.put(icon, json={'path': child, 'icon': 'music'}).status_code == 403
        login(c)
    assert c.patch(folders, json={**rename, 'name': 'A_'}).status_code == 409
    c.patch(folders, json=rename).raise_for_status()
    assert c.put(item + '/category', json={'path': child, 'existingOnly': True}).status_code == 404
    run_job(settings, running)
    state = c.get('/api/state').json()
    assert len(state['notes']) == 2 and {n['category'] for n in state['notes']} == {'Раздел/A%'}
    c.patch(folders, json={'path': 'Раздел', 'operation': 'rename', 'name': 'A%'}).raise_for_status()
    c.patch(folders, json={'path': 'A%', 'operation': 'remove-level'}).raise_for_status()
    c.patch(folders, json={'path': '', 'operation': 'rename', 'name': 'Основы'}).raise_for_status()
    state = c.get('/api/state').json()
    category = state['courses'][0]
    assert category['title'] == 'Основы' and set(category['folders']) == {'A%', 'A_'}
    assert category['folderIcons'] == {'A%': 'code'}
    assert {n['category'] for n in state['notes']} == {'A%'}
    assert c.get(item + '/export').text == original['markdown']
    assert c.get(item).json()['revision'] == original['revision']


def test_slide_placement_follows_explanation_and_preserves_code_examples():
    from backend.slides import embed_slides
    doc = '## Раздел\n\n[[slide:1]]\n\nОбъяснение.\n\n[[slide:2]]\n\n```text\n[[slide:3]]\n```\n\n[[slide:1]]\n[[slide:499]]'
    result = embed_slides(doc, 'asset', 3, None)
    assert result.index('Объяснение.') < result.index('![Слайд 1]') < result.index('![Слайд 2]')
    assert result.count('![Слайд') == 2
    assert '```text\n[[slide:3]]\n```' in result
    assert embed_slides('## Раздел\n\nТекст.', 'asset', 9, None) == '## Раздел\n\nТекст.'
    assert '![Слайд' not in embed_slides(doc, 'asset', 3, 0)
    assert embed_slides(doc, 'asset', 3, 1).count('![Слайд') == 1


def test_shared_note_authorship_and_attachment_permissions(env):
    c, _, author, editor = env
    cid = course(c, 'shared')
    owner_note = note(c, cid)
    share(c, cid, 'editor')
    login(c, 'reader')
    editor_note = note(c, cid)
    own_path = '/api/notes/' + editor_note['id']
    owner_path = '/api/notes/' + owner_note['id']
    assert editor_note['createdBy'] == editor['id']
    assert c.get(owner_path).json()['createdBy'] == author['id']
    assert c.delete(owner_path).status_code == 403

    login(c)
    image = PNG + b'synthetic'
    asset = c.post(own_path + '/assets', files={'file': ('x.png', image, 'image/png')})
    assert asset.status_code == 201, asset.text
    url = asset.json()['url']
    markdown = f'![Иллюстрация]({url})'
    c.patch(own_path, json={'title': 'Заметка редактора', 'markdown': markdown, 'revision': 1}).raise_for_status()

    login(c, 'reader')
    assert c.patch(own_path, json={'title': 'Редактор', 'markdown': '', 'revision': 2}).status_code == 403
    assert c.post(own_path + '/revisions/1/restore', json={'revision': 2}).status_code == 403
    c.patch(own_path, json={'title': 'Правки редактора', 'markdown': markdown + '\n\nТекст.', 'revision': 2}).raise_for_status()
    c.delete(own_path).raise_for_status()
    assert c.get(own_path).status_code == 404
    assert c.get(url).content == image
    second = note(c, cid)

    login(c)
    c.delete('/api/notes/' + second['id']).raise_for_status()


def test_note_history_restores_attachments_and_retains_recent_versions(env):
    c, _, _, _ = env
    cid = course(c, 'shared')
    original = note(c, cid)
    path = '/api/notes/' + original['id']
    assert c.get(path + '/revisions').json() == {'revision': 1, 'versions': []}
    upload = c.post(path + '/assets', files={'file': ('x.png', PNG + b'synthetic', 'image/png')})
    upload.raise_for_status()
    asset = upload.json()
    attached = f"![Иллюстрация]({asset['url']})"
    c.patch(path, json={'title': 'С иллюстрацией', 'markdown': attached, 'revision': 1}).raise_for_status()
    c.patch(path, json={'title': 'Новая правка', 'markdown': 'Один текст', 'revision': 2}).raise_for_status()
    assert c.delete('/api/storage/assets/' + asset['id']).status_code == 409
    history = c.get(path + '/revisions').json()
    assert history['revision'] == 3
    assert [version['revision'] for version in history['versions']] == [2, 1]
    assert c.get(path + '/revisions/2').json() == {'title': 'С иллюстрацией', 'markdown': attached}
    assert c.post(path + '/revisions/2/restore', json={'revision': 2}).status_code == 409
    result = c.post(path + '/revisions/2/restore', json={'revision': 3})
    result.raise_for_status()
    assert result.json()['revision'] == 4 and result.json()['markdown'] == attached
    assert c.get(asset['url']).status_code == 200
    for revision in range(4, 26):
        c.patch(path, json={'title': f'Версия {revision + 1}', 'markdown': '', 'revision': revision}).raise_for_status()
    versions = c.get(path + '/revisions').json()['versions']
    assert [version['revision'] for version in versions] == list(range(25, 5, -1))
    assert c.get(path + '/revisions/2').status_code == 404
    c.delete('/api/storage/assets/' + asset['id']).raise_for_status()
    share(c, cid, 'viewer')
    login(c, 'reader')
    assert c.get(path + '/revisions').status_code == 403
    assert c.get(path + '/revisions/25').status_code == 403
    assert c.post(path + '/revisions/25/restore', json={'revision': 26}).status_code == 403

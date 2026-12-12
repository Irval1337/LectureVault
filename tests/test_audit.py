import io
import zipfile
from pathlib import Path

import pytest

from backend.db import connect, now, note_asset_ids
from backend.manage import backup, restore
from backend.note_export import localized_markdown
from tests.images import PNG
from tests.test_api import course, env, job, login, note, settings_at, share


def test_publish_copy_move_and_stale_save(env):
    c, settings, author, reader = env
    source = course(c)
    dest = course(c, title='Для группы')
    share(c, dest, 'editor')
    item = note(c, source, 'Личное')
    url = '/api/notes/' + item['id']
    def upload(name):
        return c.post(url + '/assets', files={'file': (name, PNG + name.encode())}).raise_for_status().json()['url']
    image = upload('image.png')
    hidden = upload('draft.png')
    text = f'![Фото]({image})'
    c.patch(url, json=dict(title='Готово', markdown=text, revision=1)).raise_for_status()
    def files(path):
        with zipfile.ZipFile(io.BytesIO(c.get(path + '/export?format=zip').raise_for_status().content)) as z:
            return z.namelist()
    assert files(url) == ['Готово.md', 'assets/01-image.png']
    path = url + '/category'
    target = dict(courseId=dest, path='')
    warning = c.put(path, json=target)
    assert warning.status_code == 409
    target['confirmation'] = warning.json()['detail']['confirmation']
    c.post('/api/courses/' + dest + '/invite', json={'role':'viewer'}).raise_for_status()
    warning = c.put(path, json=target)
    assert warning.status_code == 409
    target['confirmation'] = warning.json()['detail']['confirmation']
    copy = c.put(path, json={**target, 'currentCopy': True}).raise_for_status().json()['copyId']
    assert c.get(url).json()['courseId'] == source
    c.put(path, json=target).raise_for_status()
    assert c.patch(url, json=dict(title='Вкладка', markdown='Секрет', revision=2)).status_code == 409
    login(c, 'reader')
    assert c.get(hidden).status_code == 404
    assert files('/api/notes/' + copy) == ['Готово.md', 'assets/01-image.png']
    assert not c.get('/api/notes/' + copy + '/revisions').json()['versions']
    assert c.get(url + '/revisions/1').json()['markdown'] == 'Личное'


def test_invite_requires_branch_confirmation_and_noop_keeps_token(env):
    c, _, _, _ = env
    source = course(c)
    target = course(c, title='Другая')
    invite = c.post(f'/api/courses/{target}/invite', json={'role':'viewer'}).json()
    response = c.put(f'/api/courses/{source}/location', json={'courseId':target})
    assert response.status_code == 409 and 'ссылке' in response.json()['detail']['message']
    share(c, target, 'editor')
    login(c, 'reader')
    for action in ('preview', 'accept', 'preview'):
        result = c.post('/api/invitations/' + action, json=invite).raise_for_status().json()
        assert result['role'] == result['currentRole'] == 'editor'


def test_incomplete_backup_and_limits(env, tmp_path):
    c, settings, _, _ = env
    url = '/api/notes/' + note(c, course(c))['id'] + '/assets'
    c.post(url, files={'file': ('a.png', PNG)}).raise_for_status()
    output = tmp_path / 'snapshot.tar.gz'
    with connect(settings) as db:
        image = Path(db.execute('SELECT path FROM assets').fetchone()[0])
    image.unlink()
    with pytest.raises(SystemExit, match='Missing'):
        backup(settings, output)
    image.write_bytes(bytes(len(PNG)))
    with pytest.raises(SystemExit, match='checksum'):
        backup(settings, output)
    image.write_bytes(PNG)
    settings.backup_limit = 10
    with pytest.raises(SystemExit, match='BACKUP_MAX_BYTES'):
        backup(settings, output)
    assert not output.exists()
    settings.backup_limit = 1024**3
    backup(settings, output)
    destination = settings_at(tmp_path / 'restore', backup_limit=10)
    with pytest.raises(SystemExit, match='limit'):
        restore(destination, output)
    assert not destination.data.exists()


def test_markdown_export_excludes_code_and_preserves_captions():
    asset = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    url = '/api/assets/' + asset
    literal = f'`{url}`\n\n```md\n![Код]({url})\n```\n\n'
    assert not note_asset_ids(literal)
    text = literal + f'![Слайд]({url}/slides/1.jpg "[width=75%]")'
    assert localized_markdown(text, {asset: 'assets/p.pdf'}) == literal + '[Слайд](assets/p.pdf#page=1 "[width=75%]")'


def test_image_validation_and_migration(env):
    c, _, _, _ = env
    cid = course(c, title='Курс')
    url = '/api/notes/' + note(c, cid)['id'] + '/assets'
    assert c.post(url, files={'file': ('a.png', PNG[:8])}).status_code == 422
    c.post(url, files={'file': ('a'*179+'.png', PNG)}).raise_for_status()
    payload = dict(courses=[dict(id='c',title='курс',folders=['А/Б'])],
                   notes=[dict(courseId='c',title='Импорт',category='В',markdown='Абзац')])
    c.post('/api/import',json=payload).raise_for_status()
    state = c.get('/api/state').json()
    assert len({course['title'].casefold() for course in state['courses']}) == 2
    assert set(state['courses'][-1]['folders']) == {'А','А/Б','В'}
    assert next(n for n in state['notes'] if n['title']=='Импорт')['category']=='В'


def test_sync_and_capacity(env):
    c, settings, _, _ = env
    cid = course(c)
    state = c.get('/api/state',headers={'X-LectureVault-Sync':'start'}).json()
    headers = {'X-LectureVault-Sync': state['sync']}
    assert c.get('/api/state',headers=headers).json() == dict(sync=state['sync'],progress={})
    with connect(settings) as db:
        db.executemany("INSERT INTO notes(id,course_id,title,origin,created_at,updated_at) VALUES(?,?,'Лекция','manual',1,1)",
                       [(str(i),cid) for i in range(5000)])
    assert len(c.get('/api/state',headers=headers).json()['notes']) == 5000
    assert c.get(f'/api/courses/{cid}/generation-capacity').status_code == 507
    assert job(c, cid).status_code == 507


def test_service_poll_does_not_count_as_activity(env, monkeypatch):
    c, settings, _, _ = env
    start = now()
    for minute in [40, 80, 121]:
        monkeypatch.setattr('backend.auth.now', lambda: start + minute * 60_000)
        assert c.get('/api/state').status_code == (200 if minute < 120 else 401)


def test_quota_race_keeps_result_private_and_recoverable_without_regeneration(env, monkeypatch):
    from backend import note_quota, worker
    c, settings, _, _ = env
    cid = course(c)
    share(c, cid, 'editor')
    submitted = job(c, cid).raise_for_status().json()['id']
    url = '/api/jobs/' + submitted
    # A nonempty note can be admitted, but the result is larger than the space left.
    monkeypatch.setattr(note_quota, 'MAX_BYTES', 1)
    worker.run_job(settings, worker.claim(settings))
    failed = c.get(url).json()
    assert failed['errorCode'] == 'NOTE_QUOTA_RESULT' and not failed['canRetry']
    assert c.post(url + '/retry').status_code == 409
    assert c.post(url + '/save-result').status_code == 507
    markdown = c.get(url + '/result.md').raise_for_status().text
    assert len(markdown) > 10
    login(c, 'reader')
    assert c.get(url + '/result.md').status_code == 403
    assert c.post(url + '/save-result').status_code == 403
    login(c)
    monkeypatch.setattr(note_quota, 'MAX_BYTES', len(markdown.encode()))
    saved = c.post(url + '/save-result').raise_for_status().json()['noteId']
    assert c.get('/api/notes/' + saved).json()['markdown'] == markdown
    assert c.get(url).json()['status'] == 'ready'
    assert c.post(url + '/save-result').status_code == 410
    assert c.get(url + '/result.md').status_code == 410
    assert worker.claim(settings) is None


def test_pending_result_expires_and_is_removed(env, monkeypatch):
    from backend import note_quota, worker
    from backend.generated_notes import discard_expired_results
    c, settings, _, _ = env
    submitted = job(c, course(c)).raise_for_status().json()['id']
    monkeypatch.setattr(note_quota, 'MAX_BYTES', 1)
    worker.run_job(settings, worker.claim(settings))
    with connect(settings) as db:
        db.execute('UPDATE pending_results SET expires=0')
    url = '/api/jobs/' + submitted
    assert c.get(url + '/result.md').status_code == 410
    with connect(settings) as db:
        discard_expired_results(db)
        assert not db.execute('SELECT * FROM pending_results').fetchone()
    assert c.get(url).json()['errorCode'] == 'NOTE_QUOTA'


def test_sync_sends_only_jobs_then_progress_and_resets_after_revocation(env):
    c, settings, _, reader = env
    cid = course(c)
    share(c, cid)
    login(c, 'reader')
    def poll(token='start'):
        return c.get('/api/state',headers={'X-LectureVault-Sync':token}).raise_for_status().json()
    initial = poll()
    login(c)
    jid = job(c, cid).raise_for_status().json()['id']
    login(c, 'reader')
    queue = poll(initial['sync'])
    assert set(queue) == {'sync', 'jobs'} and queue['jobs'][0]['id'] == jid
    with connect(settings) as db:
        db.execute("""UPDATE jobs SET status='transcribing', payload=json_set(payload,'$.mode','real') WHERE id=?""", (jid,))
    stage = poll(queue['sync'])
    directory = settings.jobs / jid
    directory.mkdir(exist_ok=True)
    (directory / 'recognition.progress').write_text('21')
    update = poll(stage['sync'])
    assert update == {'sync':stage['sync'], 'progress':{jid:21}}
    with connect(settings) as db:
        db.execute('DELETE FROM members WHERE user_id=? AND course_id=?', (reader['id'],cid))
    revoked = poll(stage['sync'])
    assert revoked['jobs'] == revoked['courses'] == revoked['notes'] == []


def test_branch_move_leaves_unsaved_images_behind(env):
    c, _, _, _ = env
    cid = course(c)
    target = course(c, title='Архив')
    share(c, target)
    c.post('/api/courses/' + cid + '/folders', json={'name':'Тема'}).raise_for_status()
    item = c.post('/api/notes', json={'courseId':cid,'category':'Тема'}).raise_for_status().json()
    path = '/api/notes/' + item['id']
    image = c.post(path + '/assets', files={'file':('draft.png', PNG)}).raise_for_status().json()['url']
    url = '/api/courses/' + cid + '/location'
    params = {'courseId':target,'path':'Тема'}
    params['confirmation'] = c.put(url, json=params).json()['detail']['confirmation']
    c.put(url, json=params).raise_for_status()
    assert c.get(image).status_code == 200
    login(c,'reader')
    assert c.get(path).status_code == 200
    assert c.get(image).status_code == 404

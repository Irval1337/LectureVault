"""Real submissions and worker lanes, with no external or paid requests."""
import json
import shutil
import subprocess
from io import BytesIO
from pathlib import Path
from uuid import uuid4
from zipfile import ZipFile

import pytest
from fastapi import HTTPException

from backend import worker
from backend.db import connect, initialize
from backend.media import MAX_TRANSCRIPT_BYTES
from runner import provider, server
from tests.test_api import course, env, login, share
from tests.test_generation import JPEG

PDF = ('Лекция.pdf', b'%PDF-1.7 synthetic')
AUDIO = ('Лекция.mp3', b'ID3synthetic')
TEXT = ('Конспект.txt', 'Продолжение следует...\r\nТаблица состоит из ячеек.\n'.encode())
VIDEO = ('Лекция.webm', b'\x1aE\xdf\xa3synthetic')


def submit(client, cid, files=None, *, key=None, **options):
    metadata = dict(courseId=cid, title='Алгоритмы', provider='openai', model='study')
    metadata.update(options)
    return client.post('/api/jobs', data={'metadata': json.dumps(metadata)}, files=files,
                       headers={'Idempotency-Key': key or str(uuid4())})


@pytest.fixture
def pipeline(monkeypatch):
    calls = []

    def model(body, _config, _option, system, prompt, **kwargs):
        calls.append(('model', (system, json.loads(prompt), kwargs['images'])))
        return '## Ячейки\n\nПояснение.' + ('\n\n[[slide:1]]' if body.pageCount else '')

    def rpc(settings, service, path, body, **_):
        calls.append((path, body))
        if path == '/providers/status':
            return {'providers': [{'id': 'openai', 'connected': True, 'models': [
                {'id': 'study'}, {'id': 'vision', 'supportsImages': True}]}]}
        if path == '/generate':
            assert service == settings.providers_url
            try:
                return provider.generate_note(provider.GenerateInput(**body))
            except HTTPException as error:
                raise worker.JobError(error.detail['code'], error.detail['message']) from None
        assert service == settings.media_url
        if path == '/transcribe':
            return {'text': 'Текст распознанной речи.'}
        if path == '/slides':
            if body['cachedVersion'] == 'v1':
                return {'unchanged': True}
            return {'text': '[Слайд 1] Ячейки', 'pages': 1, 'cacheVersion': 'v1'}
        if path == '/slide-preview':
            return {'jpeg': JPEG}
        pytest.fail('Unexpected RPC: ' + path)

    monkeypatch.setattr(worker, 'rpc', rpc)
    monkeypatch.setattr(provider, 'generation_context', lambda *_: ({}, {}))
    monkeypatch.setattr(provider, 'call_model', model)
    return calls


def process(settings, jid, speech=False):
    if speech:
        assert not worker.claim(settings, 'generation')
        row = worker.claim(settings, 'speech')
        assert row['id'] == jid
        worker.run_recognition(settings, row)
    assert not worker.claim(settings, 'speech')
    row = worker.claim(settings, 'generation')
    assert row['id'] == jid
    worker.run_job(settings, row)


@pytest.mark.parametrize('files,kind', [({'pdf': PDF}, 'pdf'), ({'text': TEXT}, 'text'), ({'audio': AUDIO}, 'audio'),
                                       ({'video': VIDEO}, 'video'), ({'video': VIDEO, 'pdf': PDF}, 'video'),
                                       ({'audio': AUDIO, 'pdf': PDF}, 'audio'), ({'text': TEXT, 'pdf': PDF}, 'text')])
def test_source_lanes_prompts_exports_and_regeneration(env, pipeline, files, kind):
    client, settings, _, _ = env
    cid = course(client)
    recording = kind in ('video', 'audio')
    key = str(uuid4())
    jid = submit(client, cid, files, key=key).raise_for_status().json()['id']
    route = '/api/jobs/' + jid
    job = client.get(route).json()
    assert job['sourceKind'] == kind and 'pdfPath' not in job
    if recording:
        assert client.get('/api/assets/' + job['sourceAssetId']).status_code == 404
        usage = client.get('/api/storage').json()
        assert usage['temporary'] == len(files[kind][1]) and usage['reserved'] == MAX_TRANSCRIPT_BYTES
        assert next(item for item in usage['items'] if item['temporary'])['kind'] == kind
    else:
        assert not job['sttProvider']
    process(settings, jid, recording)
    job = client.get(route).json()
    assert job['status'] == 'ready' and 'sourceAssetId' not in job
    assert ('transcriptAssetId' in job) == (kind != 'pdf')
    assert [path for path, _ in pipeline].count('/transcribe') == int(recording)
    assert [path for path, _ in pipeline].count('/slides') == int('pdf' in files)
    assert pipeline[-1][0] == 'model'
    system, data, images = pipeline[-1][1]
    assert not images and bool(data['slides']) == ('pdf' in files)
    assert data['transcript'] == ('Текст распознанной речи.' if recording else TEXT[1].decode() if kind == 'text' else '')
    assert {'text': 'текст пользователя', 'audio': 'аудиозаписи', 'video': 'звуковой дорожки видео', 'pdf': 'только PDF'}[kind] in system
    assert 'Не добавляй отсутствующие' in system
    usage = client.get('/api/storage').json()
    assert not usage['temporary'] and not usage['reserved']
    assert {item['kind'] for item in usage['items']} == (set(files) - {'video', 'audio'}) | ({'transcript'} if recording else set())
    url = '/api/notes/' + job['noteId']
    with ZipFile(BytesIO(client.get(url + '/export?format=zip').raise_for_status().content)) as archive:
        attached = {Path(name).suffix: archive.read(name) for name in archive.namelist() if name.startswith('assets/')}
        assert ('.pdf' in attached) == ('pdf' in files)
        assert attached.get('.txt', b'').decode() == data['transcript']
    assert submit(client, cid, files, key=key).json()['id'] == jid
    pipeline.clear()
    regenerated = submit(client, cid, reuseJobId=jid).raise_for_status().json()['id']
    process(settings, regenerated)
    second = client.get('/api/jobs/' + regenerated).json()
    assert second['status'] == 'ready' and second['noteId'] != job['noteId']
    assert second['sourceKind'] == kind and second['fromSaved']
    assert second.get('transcriptAssetId') == job.get('transcriptAssetId')
    assert second.get('pdfAssetId') == job.get('pdfAssetId')
    assert bool(second.get('slidesReused')) == ('pdf' in files)
    assert not any(path == '/transcribe' for path, _ in pipeline)
    assert pipeline[-1][1][1] == data


@pytest.mark.parametrize('extension', ['mp3', 'wav', 'm4a', 'ogg', 'flac'])
def test_audio_formats_use_existing_normalization(env, pipeline, monkeypatch, tmp_path, extension):
    if not shutil.which('ffmpeg') or not shutil.which('ffprobe'):
        pytest.skip('Install FFmpeg to test local audio decoding')
    client, settings, _, _ = env
    path = tmp_path / ('example.' + extension)
    subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=0.5', str(path)],
                   timeout=10, check=True)
    monkeypatch.setattr(server, 'JOBS', settings.jobs)
    monkeypatch.setattr(server, 'engine_version', lambda *_: 'f' * 64)
    monkeypatch.setattr(server, 'run', lambda argv, **kw: subprocess.check_output(argv, cwd=kw['cwd'], timeout=10).decode())
    monkeypatch.setattr(server, 'recognize', lambda *_: 'Текст тестовой аудиозаписи.')
    offline = worker.rpc

    def rpc(settings, service, endpoint, body, **options):
        if endpoint == '/transcribe':
            pipeline.append((endpoint, body))
            return server.transcribe(server.MediaInput(**body))
        return offline(settings, service, endpoint, body, **options)

    monkeypatch.setattr(worker, 'rpc', rpc)
    jid = submit(client, course(client), {'audio': (path.name, path.read_bytes())}).raise_for_status().json()['id']
    process(settings, jid, True)
    calls = [body for name, body in pipeline if name == '/transcribe']
    assert len(calls) == 2 and calls[0]['prepareAudio'] and calls[1]['preparedAudio']
    assert pipeline[-1][1][1]['transcript'] == 'Текст тестовой аудиозаписи.'
    assert not list((settings.jobs / jid).glob('*'))


def test_scan_needs_images_and_allows_switch_without_upload_or_stt(env, pipeline, monkeypatch):
    client, settings, _, _ = env
    cid = course(client)
    old = worker.rpc

    def rpc(settings, service, path, body, **kwargs):
        if path == '/slides':
            return {'text': '', 'pages': 2}
        return old(settings, service, path, body, **kwargs)

    monkeypatch.setattr(worker, 'rpc', rpc)
    jid = submit(client, cid, {'pdf': PDF}).json()['id']
    process(settings, jid)
    failed = client.get('/api/jobs/' + jid).json()
    assert failed['errorCode'] == 'IMAGE_MODEL_REQUIRED' and failed['failedStage'] == 'preparing'
    assert not failed['canRetry'] and not failed['retryNeedsVideo']
    assert client.post('/api/jobs/' + jid + '/retry').status_code == 409
    assert [path for path, _ in pipeline] == ['/providers/status']
    switched = submit(client, cid, model='vision', reuseJobId=jid).raise_for_status().json()['id']
    process(settings, switched)
    assert client.get('/api/jobs/' + switched).json()['status'] == 'ready'
    _, data, images = pipeline[-1][1]
    assert not data['slides'] and not data['transcript'] and data['imagePages'] == [1, 2]
    assert [image.page for image in images] == [1, 2]


def test_empty_ambiguous_or_corrupt_uploads_are_not_queued(env, pipeline):
    client, settings, _, _ = env
    cid = course(client)
    for files in [None, {'audio': AUDIO, 'text': TEXT}, {'audio': AUDIO, 'video': VIDEO},
                  [('pdf', PDF), ('pdf', PDF)], {'text': TEXT, 'pdf': ('empty.pdf', b'')},
                  {'pdf': ('fake.pdf', b'not pdf')}, {'audio': ('a.wav', b'RIFF0000jpeg')},
                  {'audio': ('empty.ogg', b'')}, {'audio': ('a.exe', b'ID3not audio')},
                  *[{'text': ('a.txt', raw)} for raw in [b'', b' \n', b'\xff\xff', b'bin\x00ary', b'a' * 1_000_001]]]:
        assert submit(client, cid, files).status_code == 422
    assert not client.get('/api/state').json()['jobs']
    assert not list((settings.data / 'assets').iterdir())
    assert not list(settings.jobs.rglob('*.*'))
    with connect(settings) as db:
        assert not db.execute('SELECT 1 FROM file_leases').fetchone()
        assert not db.execute('SELECT 1 FROM job_submissions').fetchone()


def test_non_speech_quota_acl_retry_and_deletion(env, pipeline):
    client, settings, _, _ = env
    settings.environment, settings.stt_provider = 'development', 'openrouter'
    cid = course(client)
    files = {'text': ('lecture.txt', TEXT[1] * 3000), 'pdf': PDF}
    assert submit(client, cid, {'audio': AUDIO}, sourceKind='text').status_code == 403
    settings.user_quota = len(files['text'][1]) + len(PDF[1]) - 1
    assert submit(client, cid, files).status_code == 507
    assert not list((settings.data / 'assets').iterdir())
    settings.user_quota += 1
    key = str(uuid4())
    jid = submit(client, cid, files, key=key).raise_for_status().json()['id']
    assert submit(client, cid, {'text': TEXT}, key=key).status_code == 409
    assert worker.claim(settings, 'generation')['id'] == jid
    initialize(settings)
    worker.recover_interrupted(settings)
    route = '/api/jobs/' + jid
    failed = client.get(route).json()
    assert failed['canRetry'] and not failed['retryNeedsVideo']
    assert client.post(route + '/retry', files={'video': VIDEO}).status_code == 409
    client.post(route + '/retry').raise_for_status()
    process(settings, jid)
    ready = client.get(route).json()
    assert ready['status'] == 'ready' and ready['attempt'] == 1
    assert not any(path == '/transcribe' for path, _ in pipeline)
    assert 'Таблица состоит' not in json.dumps(client.get('/api/state').json(), ensure_ascii=False)
    assert client.get('/api/storage').json()['used'] == settings.user_quota
    text = '/api/assets/' + ready['transcriptAssetId']
    assert client.get(text).content == files['text'][1]
    login(client, 'reader')
    other = course(client)
    for path in (text, route, '/api/assets/' + ready['pdfAssetId'], '/api/notes/' + ready['noteId'] + '/export?format=zip'):
        assert client.get(path).status_code == 404
    assert submit(client, other, reuseJobId=jid).status_code == 404
    other_job = submit(client, other, files).raise_for_status().json()['id']
    other_text = client.get('/api/jobs/' + other_job).json()['transcriptAssetId']
    assert other_text != ready['transcriptAssetId']
    login(client)
    client.delete('/api/storage/assets/' + ready['transcriptAssetId']).raise_for_status()
    assert client.get(text).status_code == 404
    assert 'transcriptAssetId' not in client.get(route).json()
    client.delete('/api/courses/' + cid).raise_for_status()
    login(client, 'reader')
    assert client.get('/api/assets/' + other_text).content == files['text'][1]
    client.delete('/api/courses/' + other).raise_for_status()
    assert not list((settings.data / 'assets').iterdir()) and not list((settings.jobs / 'blobs').iterdir())


def test_manual_text_cannot_resurrect_a_deleted_speech_result_on_retry(env, pipeline, monkeypatch):
    client, settings, _, _ = env
    cid = course(client)
    old = worker.rpc
    recognition = []

    def keyed(settings, service, path, body, **options):
        if path == '/transcribe':
            if body.get('preparedAudio'):
                recognition.append(body['jobId'])
            return {'audioSha256': 'a' * 64, 'engineVersion': 'b' * 64, 'text': 'Одинаковые байты текста.'}
        return old(settings, service, path, body, **options)

    monkeypatch.setattr(worker, 'rpc', keyed)
    first = submit(client, cid, {'audio': AUDIO}).json()['id']
    process(settings, first, True)
    tid = client.get('/api/jobs/' + first).json()['transcriptAssetId']
    content = client.get('/api/assets/' + tid).content
    manual = submit(client, cid, {'text': ('same.txt', content)}).json()['id']
    process(settings, manual)
    copy = submit(client, cid, reuseJobId=first).json()['id']
    route = '/api/jobs/' + copy
    assert worker.claim(settings, 'generation')['id'] == copy
    worker.recover_interrupted(settings)
    client.delete('/api/storage/assets/' + tid).raise_for_status()
    assert client.get(route).json()['retryNeedsVideo']
    client.post(route + '/retry', files={'audio': AUDIO}).raise_for_status()
    assert not client.get(route).json().get('fromSaved')
    process(settings, copy, True)
    assert recognition == [first, copy]
    assert client.get(route).json()['status'] == 'ready'


def test_audio_retry_replacement_is_private_and_does_not_bypass_limits(env, pipeline, monkeypatch):
    client, settings, _, _ = env
    cid = course(client, 'shared')
    share(client, cid, 'editor')
    login(client, 'reader')
    old = worker.rpc

    def damaged(settings, service, path, body, **kwargs):
        if path == '/transcribe':
            raise worker.JobError('INVALID_AUDIO', 'Неверная запись.')
        return old(settings, service, path, body, **kwargs)

    monkeypatch.setattr(worker, 'rpc', damaged)
    jid = submit(client, cid, {'audio': AUDIO, 'pdf': PDF}).json()['id']
    route = '/api/jobs/' + jid
    worker.run_recognition(settings, worker.claim(settings, 'speech'))
    failed = client.get(route).json()
    assert failed['canRetry'] and failed['videoExpiresAt']
    assert client.post(route + '/retry', files={'video': VIDEO}).status_code == 422
    login(client)
    assert client.get('/api/assets/' + failed['sourceAssetId']).status_code == 404
    assert client.post(route + '/retry').status_code == 403
    client.put('/api/storage/editor-limit', json={'percent': 0}).raise_for_status()
    login(client, 'reader')
    assert submit(client, cid, {'text': TEXT}).status_code == 507
    assert client.post(route + '/retry', files={'audio': AUDIO}).status_code == 507
    assert client.get(route).json()['sourceAssetId'] == failed['sourceAssetId']
    login(client)
    client.put('/api/storage/editor-limit', json={'percent': 25}).raise_for_status()
    login(client, 'reader')
    monkeypatch.setattr(worker, 'rpc', old)
    client.post(route + '/retry', files={'audio': ('new.flac', b'fLaCsynthetic')}).raise_for_status()
    process(settings, jid, True)
    assert client.get(route).json()['pdfAssetId'] == failed['pdfAssetId']
    assert not list(settings.jobs.rglob('*.mp3')) and not list(settings.jobs.rglob('*.flac'))


def test_empty_material_does_not_become_a_note(env, pipeline, monkeypatch):
    client, settings, _, _ = env
    jid = submit(client, course(client), {'text': TEXT}).json()['id']
    monkeypatch.setattr(provider, 'call_model', lambda *_a, **_kw: '[[no_material]]')
    body = provider.GenerateInput(userId=str(uuid4()), provider='openai', model='study', effort='medium',
                                  title='Тема', preset='lecture', length='medium', instructions='', transcript='')
    with pytest.raises(HTTPException) as error:
        provider.generate_note(body.model_copy(update={'sourceKind': 'pdf'}))
    assert error.value.detail['code'] == 'NO_MATERIAL'
    process(settings, jid)
    assert client.get('/api/jobs/' + jid).json()['errorCode'] == 'NO_MATERIAL'
    assert not client.get('/api/state').json()['notes']

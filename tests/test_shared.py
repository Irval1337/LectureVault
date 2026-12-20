"""Shared generation travels through the real API, queue and provider adapter with offline replies."""
import json
from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

import httpx
import pytest
from fastapi import HTTPException

from backend import shared as allowance, worker
from backend.db import connect
from backend.providers import ANTHROPIC_BASE, OPENAI_BASE
from runner import compatible, provider, shared
from runner.compatible import request as http_request
from tests.test_api import course, env, login
from tests.test_generation import JPEG, USER

KEY = 'synthetic-server-token'
MODEL = 'study/model:free'
VIDEO = ('lecture.mp4', b'0000ftypmp42' + b'0' * 40)


@pytest.fixture(autouse=True)
def configured(monkeypatch, tmp_path):
    for name, value in dict(PROVIDER='openrouter', BASE_URL='', MODEL=MODEL, API_KEY=KEY,
                            DAILY_LIMIT='3', USER_DAILY_LIMIT='2', IMAGES='0').items():
        monkeypatch.setenv('LV_SHARED_LLM_' + name, value)
    monkeypatch.setattr(provider, 'PROFILES', tmp_path / 'profiles')
    monkeypatch.setattr(shared, 'quota_pause', None)
    calls = []

    def request(config, endpoint, payload=None, **options):
        assert config['key'] == KEY and endpoint == 'chat/completions'
        calls.append((config['baseUrl'], payload))
        return {'choices': [{'message': {'content': '## Конспект\n\nТекст.'}, 'finish_reason': 'stop'}]}

    def rpc(_settings, _service, path, body, **options):
        try:
            if path == '/providers/status':
                return provider.provider_status(body)
            if path == '/transcribe':
                return {'text': 'Лекция с примерами'}
            if path == '/slides':
                return {'text': '[Слайд 1] Материал из презентации', 'pages': 1}
            if path == '/generate':
                return provider.generate(provider.GenerateInput(**body))
            raise AssertionError(path)
        except HTTPException as error:
            raise worker.JobError(error.detail['code'], error.detail['message']) from None

    monkeypatch.setattr(worker, 'rpc', rpc)
    monkeypatch.setattr(compatible, 'request', request)
    return calls


def catalog(client):
    response = client.get('/api/providers').raise_for_status()
    assert KEY not in response.text and 'baseUrl' not in response.text
    return next(p for p in response.json()['providers'] if p['id'] == 'shared')


def submit(client, cid, target, key=None, **options):
    metadata = {'title': 'Лекция', 'courseId': cid, 'provider': 'shared', 'model': MODEL,
                'sharedTarget': target, **options}
    return client.post('/api/jobs', data={'metadata': json.dumps(metadata)},
                       files={'video': VIDEO} if not options.get('reuseJobId') else None,
                       headers={'Idempotency-Key': key or str(uuid4())})


def generation():
    return provider.GenerateInput(userId=USER, provider='shared', sharedTarget=shared.catalog()[0]['sharedTarget'],
                                  model=MODEL, effort='medium', preset='lecture', title='Лекция',
                                  length='medium', instructions='', transcript='Материал')


@pytest.mark.parametrize('service,base', [('openai', OPENAI_BASE), ('openrouter', 'https://openrouter.ai/api/v1'),
                                          ('claude', ANTHROPIC_BASE), ('anthropic', ANTHROPIC_BASE),
                                          ('compatible', 'https://model.example/v1')])
def test_shared_service_is_fixed_and_independent_of_profiles(configured, monkeypatch, service, base):
    monkeypatch.setenv('LV_SHARED_LLM_PROVIDER', service)
    if service == 'compatible':
        monkeypatch.setenv('LV_SHARED_LLM_BASE_URL', base + '/')
    monkeypatch.setenv('LV_SHARED_LLM_IMAGES', 'true')
    body = generation()
    body.slideImages = [provider.SlideImage(page=1, jpeg=JPEG)]
    assert provider.generate(body)['markdown'].startswith('## Конспект')
    assert len(configured) == 1
    url, payload = configured[0]
    assert url == base and payload['model'] == MODEL
    assert payload['messages'][1]['content'][-1]['type'] == 'image_url'
    assert 'reasoning_effort' not in payload and KEY not in str(payload)
    assert ('max_tokens' in payload) == (base == ANTHROPIC_BASE)
    assert not provider.PROFILES.exists()


@pytest.mark.parametrize('name,value', [
    ('API_KEY', ''), ('MODEL', ''), ('MODEL', '--invalid'), ('DAILY_LIMIT', ''), ('DAILY_LIMIT', '0'),
    ('USER_DAILY_LIMIT', '0'), ('DAILY_LIMIT', '-5'), ('USER_DAILY_LIMIT', 'abc'), ('PROVIDER', 'other'),
    ('BASE_URL', 'https://other.invalid'), ('IMAGES', 'yes'),
])
def test_invalid_or_disabled_configuration_never_calls_an_upstream(monkeypatch, configured, name, value):
    body = generation()
    monkeypatch.setenv('LV_SHARED_LLM_' + name, value)
    [item] = shared.catalog()
    assert not item['connected'] and 'настройках' in item['message']
    with pytest.raises(HTTPException) as error:
        provider.generate(body)
    assert error.value.detail['code'] == 'SHARED_UNAVAILABLE' and not configured


def test_preference_and_missing_shared_config_are_account_scoped(env, monkeypatch):
    client, _, _, _ = env
    assert client.get('/api/providers').json()['preferredProvider'] is None
    for name in ('shared', 'codex', 'claude', 'openai', 'shared'):
        assert client.put('/api/providers/preference', json={'provider': name}).status_code == 200
        assert client.get('/api/providers').json()['preferredProvider'] == name
    assert client.put('/api/providers/preference', json={'provider': 'any'}).status_code == 422
    for action in ('connect', 'disconnect', 'key'):
        assert client.post(f'/api/providers/shared/{action}', json={}).status_code == 422
    login(client, 'reader')
    assert client.get('/api/providers').json()['preferredProvider'] is None
    login(client)
    monkeypatch.delenv('LV_SHARED_LLM_PROVIDER')
    status = client.get('/api/providers').json()
    assert status['preferredProvider'] == 'shared' and not any(p['id'] == 'shared' for p in status['providers'])
    cid = course(client)
    for result in (client.get(f'/api/courses/{cid}/generation-capacity?provider=shared'), submit(client, cid, 'old')):
        assert result.status_code == 422
        assert result.json()['detail']['field'] == 'provider' and 'настройках' in result.text


def test_no_credentials_limits_replays_and_new_day(env, configured, monkeypatch):
    client, settings, _, _ = env
    cid = course(client)
    item = catalog(client)
    target = item['sharedTarget']
    assert item['connected'] and item['remaining'] == 2
    key = str(uuid4())
    endpoint = f'/api/courses/{cid}/generation-capacity?provider=shared'
    assert client.get(endpoint).status_code == 200 and not configured
    first = submit(client, cid, target, key).raise_for_status().json()['id']
    worker.run_job(settings, worker.claim(settings))
    status = client.get('/api/jobs/' + first).json()
    assert status['status'] == 'ready' and status['provider'] == 'shared' and status['model'] == MODEL
    assert len(configured) == 1 and 'sharedTarget' not in status and KEY not in str(status)
    with connect(settings) as db:
        assert KEY not in db.execute('SELECT payload FROM jobs').fetchone()[0]
        assert not db.execute('SELECT 1 FROM provider_links').fetchone()
    assert catalog(client)['remaining'] == 1
    assert submit(client, cid, target, reuseJobId=first).status_code == 201
    assert client.get(endpoint).status_code == 429
    assert client.get(endpoint + '&key=' + key).status_code == 200
    assert submit(client, cid, target, key).json()['id'] == first
    denied = submit(client, cid, target)
    assert denied.status_code == 429 and denied.json()['detail']['code'] == 'SHARED_LIMIT'
    assert 'настройках' in denied.text and len(client.get('/api/state').json()['jobs']) == 2
    login(client, 'reader')
    assert catalog(client)['remaining'] == 1
    assert submit(client, course(client), target).status_code == 201
    assert catalog(client)['remaining'] == 0
    monkeypatch.setattr(allowance, 'now', lambda: item['resetAt'])
    assert catalog(client)['remaining'] == 2


def test_pdf_and_text_share_the_daily_budget_without_speech(env, configured):
    client, settings, _, _ = env
    settings.stt_provider = 'openrouter'
    cid = course(client)
    metadata = dict(courseId=cid, title='Лекция', provider='shared', model=MODEL, sharedTarget=catalog(client)['sharedTarget'])
    for files in [{'pdf': ('example.pdf', b'%PDF-1.4 test')}, {'text': ('notes.txt', b'First topic')}]:
        response = client.post('/api/jobs', data={'metadata': json.dumps(metadata)}, files=files)
        assert response.status_code == 201
        assert not worker.claim(settings, 'speech')
        worker.run_job(settings, worker.claim(settings, 'generation'))
    assert len(configured) == 2 and not catalog(client)['remaining']
    assert client.post('/api/jobs', data={'metadata': json.dumps(metadata)}, files=files).status_code == 429
    assert len(client.get('/api/state').json()['notes']) == 2


def test_concurrent_uploads_cannot_overspend_one_remaining_attempt(env, monkeypatch):
    client, settings, _, _ = env
    cid = course(client)
    monkeypatch.setenv('LV_SHARED_LLM_DAILY_LIMIT', '1')
    target = catalog(client)['sharedTarget']
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: submit(client, cid, target), range(2)))
    assert sorted(result.status_code for result in results) == [201, 429]
    assert len(client.get('/api/state').json()['jobs']) == 1
    saved_id = next(r.json()['id'] for r in results if r.status_code == 201)
    assert {p.name for p in settings.jobs.iterdir() if p.is_dir() and p.name != 'blobs'} == {saved_id}
    assert not catalog(client)['connected']


def test_only_the_confirmed_model_and_endpoint_can_receive_material(env, monkeypatch, configured):
    client, settings, _, _ = env
    cid = course(client)
    target = catalog(client)['sharedTarget']
    for options in (dict(model='different'), dict(apiBase='https://other.invalid'), dict(effort='high')):
        assert submit(client, cid, target, **options).status_code in (409, 422)
        with pytest.raises(HTTPException):
            provider.generate(generation().model_copy(update=options))
    assert submit(client, cid, 'stale').status_code == 409
    assert client.get(f'/api/courses/{cid}/generation-capacity?provider=shared&sharedTarget=stale').status_code == 409
    assert catalog(client)['remaining'] == 2
    job_id = submit(client, cid, target).raise_for_status().json()['id']
    monkeypatch.setenv('LV_SHARED_LLM_PROVIDER', 'openai')
    worker.run_job(settings, worker.claim(settings))
    job = client.get('/api/jobs/' + job_id).json()
    assert job['errorCode'] == 'API_CHANGED' and job['transcriptAssetId'] and not job['canRetry']
    assert not configured


def test_upstream_quota_prevents_repeated_requests_and_retry_is_counted(env, configured, monkeypatch):
    client, settings, _, _ = env
    cid = course(client)
    target = catalog(client)['sharedTarget']
    job_id = submit(client, cid, target).raise_for_status().json()['id']
    with monkeypatch.context() as patch:
        patch.setattr(compatible, 'request', lambda *args, **kw: {'error': {'code': 402, 'message': KEY}})
        worker.run_job(settings, worker.claim(settings))
    job = client.get('/api/jobs/' + job_id).json()
    assert job['errorCode'] == 'SHARED_LIMIT' and 'настройках' in job['error'] and KEY not in str(job)
    assert job['canRetry'] and job['transcriptAssetId'] and not configured
    assert not catalog(client)['connected']
    assert client.post(f'/api/jobs/{job_id}/retry').status_code == 429
    monkeypatch.setattr(shared, 'quota_pause', None)
    assert catalog(client)['remaining'] == 1
    assert client.post(f'/api/jobs/{job_id}/retry').status_code == 200
    assert catalog(client)['remaining'] == 0
    worker.run_job(settings, worker.claim(settings))
    assert client.get('/api/jobs/' + job_id).json()['status'] == 'ready' and len(configured) == 1


@pytest.mark.parametrize('status,detail', [(402, {}), (429, {}), (400, {'message': 'Your credit balance is too low'})])
def test_http_credit_errors_are_sanitized(monkeypatch, status, detail):
    def respond(request):
        assert request.headers['authorization'] == 'Bearer ' + KEY
        body = json.dumps({'error': {**detail, 'secret': KEY}}).encode()
        return httpx.Response(status, stream=httpx.ByteStream(body))

    client = httpx.Client
    monkeypatch.setattr(httpx, 'Client', lambda **opts: client(transport=httpx.MockTransport(respond), **opts))
    monkeypatch.setattr(compatible, 'pinned_target', lambda base, path: (base + '/' + path, {}, {}))
    monkeypatch.setattr(compatible, 'request', http_request)
    with pytest.raises(HTTPException) as exc:
        provider.generate(generation())
    assert exc.value.detail['code'] == 'SHARED_LIMIT' and KEY not in str(exc.value.detail)

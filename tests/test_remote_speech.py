"""Real worker/SQLite/broker with synthetic PCM, an in-memory HTTP peer and virtual backoff."""
import asyncio
import base64
from email.utils import formatdate
import hashlib
import json
import logging
import struct
import time
import wave

from fastapi import HTTPException
import httpx
import pytest

from backend import media, remote_speech, transcript, worker
from backend.db import connect, initialize, now
from runner import speech
from tests.test_api import course, env, login, share
from tests.test_cache import REMUXED, submit


class Scenario:
    def __init__(self, client, settings):
        self.client = client
        self.settings = settings
        self.course = course(client)
        self.calls = []
        self.encodings = []
        self.responses = []
        self.chunks = 3
        self.variant = 0
        self.engine = 'a' * 64
        self.clock = time.monotonic()
        self.on_pause = self.before_call = None

    def start(self):
        self.id = submit(self.client, self.course)
        self.route = '/api/jobs/' + self.id

    def run(self):
        row = worker.claim(self.settings, 'speech')
        assert row['id'] == self.id
        worker.run_recognition(self.settings, row)
        return self.state()

    def state(self):
        return self.client.get(self.route).raise_for_status().json()

    def counts(self):
        with connect(self.settings) as db:
            return tuple(db.execute(f'SELECT count(*) FROM {table} WHERE job_id=?', (self.id,)).fetchone()[0]
                         for table in ('speech_checkpoints', 'speech_chunks'))

    def pause(self, seconds):
        assert 0 < seconds <= .5
        self.clock += seconds
        if self.on_pause:
            self.on_pause()

    def post(self, url, *, json, headers, timeout, trust_env):
        assert not trust_env and headers['X-Runner-Key']
        if url.endswith('/providers/status'):
            return httpx.Response(200, json={'providers': [{'id': 'openai', 'connected': True}]})
        if url.endswith('/transcribe') and json.get('prepareAudio'):
            digest = hashlib.sha256()
            path = self.settings.jobs / json['jobId'] / 'recognition.wav'
            with wave.open(str(path), 'wb') as stream:
                stream.setparams((1, 2, transcript.PCM_RATE, 0, 'NONE', 'not compressed'))
                for i in range(1, self.chunks + 1):
                    block = struct.pack('<h', i * 500 + self.variant) * (transcript.PCM_RATE * 15)
                    digest.update(block)
                    stream.writeframes(block)
            return httpx.Response(200, json={'audioSha256': digest.hexdigest(), 'engineVersion': self.engine})
        if url.endswith('/speech/encode'):
            number = 1 + json['start'] // (transcript.PCM_RATE * 15)
            self.encodings.append((number, json['bitrate']))
            return httpx.Response(200, json={'audio': base64.b64encode(b'\xff\xf3\x88\xc0' + bytes([number])).decode()})
        assert url == self.settings.providers_url + '/speech/transcribe'
        assert timeout.read > transcript.STT_CHUNK_TIMEOUT and timeout.connect < timeout.read
        if self.before_call:
            self.before_call()
        try:
            result = asyncio.run(speech.transcribe_chunk(speech.SpeechChunk(**json)))
        except HTTPException as e:
            return httpx.Response(e.status_code, json={'detail': e.detail})
        return httpx.Response(200, json=result)

    async def upstream(self, request, *, stream):
        assert stream and request.url.host == '127.0.0.1'
        payload = json.loads(request.content)
        audio = base64.b64decode(payload['input_audio']['data'])
        number = struct.unpack_from('<h', audio, 44)[0] // 500 if audio.startswith(b'RIFF') else audio[-1]
        self.calls.append(number)
        self.clock += 6
        reply = self.responses.pop(0) if self.responses else None
        if isinstance(reply, BaseException):
            raise reply
        status, data, headers = reply or (200, {'text': f'Приватный фрагмент {number}.'}, {})
        return httpx.Response(status, headers=headers, stream=httpx.ByteStream(json.dumps(data).encode()), request=request)


@pytest.fixture
def scenario(env, tmp_path, monkeypatch):
    client, settings, author, reader = env
    monkeypatch.setenv('LV_STT_PROVIDER', 'openrouter')
    monkeypatch.setenv('LV_STT_MODEL', 'openai/whisper-large-v3-turbo')
    monkeypatch.setenv('LV_STT_BASE_URL', 'http://127.0.0.1:8091/v1')
    monkeypatch.setenv('LV_LOCAL_MODEL_BASES', 'http://127.0.0.1:8091/v1')
    monkeypatch.setenv('LV_STT_FORMAT', 'wav')
    monkeypatch.setenv('LV_STT_CHUNK_SECONDS', '15')
    key = tmp_path / 'key'
    key.write_text('synthetic-private-speech-key')
    monkeypatch.setattr(speech, 'API_KEY', key)
    settings.stt_provider = 'openrouter'
    settings.stt_allowed_emails = {author['email'], reader['email']}
    client.headers['X-LectureVault-STT'] = settings.stt_target
    test = Scenario(client, settings)
    monkeypatch.setattr(httpx, 'post', test.post)
    monkeypatch.setattr(httpx.AsyncClient, 'send', test.upstream)
    monkeypatch.setattr(remote_speech, 'monotonic', lambda: test.clock)
    monkeypatch.setattr(remote_speech, 'sleep', test.pause)
    return test


def test_retries_only_failed_fragment_progress_eta_and_private_metrics(scenario, monkeypatch, caplog):
    s = scenario
    caplog.set_level(logging.INFO, logger='lecturevault.speech')
    monkeypatch.setenv('LV_STT_FORMAT', 'mp3')
    s.responses = [None, httpx.ConnectTimeout('secret exception body'), httpx.WriteTimeout('private'),
                   (429, {'error': {'message': 'confidential provider detail'}}, {'Retry-After': '27'})]
    s.start()
    updates = {}
    sync = None

    def poll():
        nonlocal sync
        if not sync:
            sync = s.client.get('/api/state', headers={'X-LectureVault-Sync': 'start'}).json()['sync']
        update = s.client.get('/api/state', headers={'X-LectureVault-Sync': sync}).json()
        assert set(update) == {'sync', 'progress', 'recognition'} and update['sync'] == sync
        assert update['progress'][s.id] == 33
        details = update['recognition'][s.id]
        assert details['completed'] == 1 and details['total'] == 3 and details['etaSeconds'] == 12
        assert details['retryLimit'] == 3 and details['retryAt'] > now()
        assert 'Приватный' not in str(update) and 'pcm_sha256' not in str(update)
        updates[details['retryNumber']] = details
        s.on_pause = None

    def watch():
        s.on_pause = poll
        if s.calls:
            assert 'retryAt' not in s.state()['recognition']

    s.before_call = watch
    result = s.run()
    assert result['status'] == 'waiting_generation'
    assert list(updates) == [1, 2, 3]
    assert s.calls == [1, 2, 2, 2, 2, 3] and s.encodings == [(1, 64), (2, 64), (3, 64)]
    assert s.counts() == (0, 0)
    events = [json.loads(r.message) for r in caplog.records if r.name == 'lecturevault.speech']
    assert [e['attempt'] for e in events] == [1, 1, 2, 3, 4, 1]
    assert [e['error_type'] for e in events[1:4]] == ['ConnectTimeout', 'WriteTimeout', 'HTTP_429']
    assert 4 <= events[1]['retry_seconds'] <= 5 and 8 <= events[2]['retry_seconds'] <= 10
    assert events[3]['retry_seconds'] == 27 and events[3]['http_status'] == 429
    assert all(e['chunk'] == i and e['job_id'] == s.id and e['audio_seconds'] == 15 and e['chunks'] == 3
               and e['payload_bytes'] > 0 and e['cache'] == 'miss' for i, e in zip(s.calls, events))
    for private in ('Приватный', 'private', 'secret', 'confidential', 'Authorization', 'Bearer', '@example', '/v1', '//OI'):
        assert private not in str(events)


@pytest.mark.parametrize(('error', 'attempts'), [
    (httpx.ReadTimeout('x'), 2), (httpx.ReadError('x'), 2), (httpx.RemoteProtocolError('x'), 4),
    (httpx.ConnectError('x'), 4), (httpx.WriteError('x'), 4), (ConnectionResetError(), 4),
    ((500, {}, {}), 4), ((502, {}, {}), 4), ((503, {}, {}), 4), ((504, {}, {}), 2),
    ((429, {'error': {'code': 'insufficient_quota'}}, {}), 1),
    ((503, {'error': {'message': 'unsupported model'}}, {}), 1),
    ((429, {}, {'Retry-After': '3600'}), 1), ((501, {}, {}), 1),
    ((402, {}, {}), 1), ((404, {'error': 'invalid model'}, {}), 1), ((422, {}, {}), 1),
])
def test_temporary_permanent_and_ambiguous_limits(scenario, error, attempts):
    s = scenario
    s.start()
    s.responses = [error] * 4
    failed = s.run()
    assert failed['status'] == 'failed' and s.calls == [1] * attempts
    assert ('повторная оплата' in failed['error']) == (attempts == 2)
    assert not list(s.settings.jobs.rglob('recognition.wav'))


def test_ambiguous_opt_out_and_timeout_after_internal_post(scenario):
    s = scenario
    s.settings.stt_ambiguous_retries = 0
    s.start()
    s.responses = [httpx.ReadTimeout('private')]
    failed = s.run()
    assert s.calls == [1] and failed['errorCode'] == 'STT_TIMEOUT' and 'оплат' in failed['error']
    s.settings.stt_ambiguous_retries = 3
    s.client.post(s.route + '/retry').raise_for_status()
    internal = []

    def lose_reply():
        internal.append(True)
        raise httpx.ReadTimeout('private RPC response')

    s.before_call = lose_reply
    failed = s.run()
    assert internal == [True] and failed['errorCode'] == 'RUNNER_UNAVAILABLE' and 'оплат' in failed['error']


def test_audio_upload_resumes_remote_mp3_and_shares_completed_pcm_with_video(scenario, monkeypatch):
    s = scenario
    monkeypatch.setenv('LV_STT_FORMAT', 'auto')
    metadata = dict(courseId=s.course, title='Запись', provider='openai', model='test')
    s.id = s.client.post('/api/jobs', data={'metadata': json.dumps(metadata)}, files={
        'audio': ('seminar.ogg', b'OggSsynthetic'), 'pdf': ('slides.pdf', b'%PDF-1.7 synthetic'),
    }).raise_for_status().json()['id']
    s.route = '/api/jobs/' + s.id
    s.responses = [None, (429, {}, {'Retry-After': '3600'})]
    failed = s.run()
    assert failed['sourceKind'] == 'audio' and failed['canRetry'] and s.counts() == (1, 1)
    initialize(s.settings)
    worker.recover_interrupted(s.settings)
    s.client.post(s.route + '/retry').raise_for_status()
    ready = s.run()
    assert ready['pdfAssetId'] == failed['pdfAssetId'] and 'sourceAssetId' not in ready
    assert ready['status'] == 'waiting_generation' and s.counts() == (0, 0)
    assert s.calls == [1, 2, 2, 3] and s.encodings == [(i, 64) for i in s.calls]
    s.start()  # The synthetic decoder emits the same PCM for this video.
    assert s.run()['transcriptReused'] and s.calls == [1, 2, 2, 3]


def test_restart_after_35_of_40_is_atomic_and_does_not_repay(scenario, caplog):
    s = scenario
    caplog.set_level(logging.INFO, logger='lecturevault.speech')
    s.chunks = 40
    s.start()

    class PowerLoss(BaseException):
        pass

    s.responses = [None] * 35 + [PowerLoss()]
    with pytest.raises(PowerLoss):
        s.run()
    assert s.calls == list(range(1, 37)) and s.counts() == (1, 35)
    assert s.state()['recognition'] == {'completed': 35, 'total': 40, 'percent': 87, 'etaSeconds': 30}
    assert 'transcriptAssetId' not in s.state()
    assert s.client.get('/api/storage').json()['reserved'] == media.MAX_TRANSCRIPT_BYTES
    # Same persistent volumes, fresh API migration and worker recovery, no scratch WAV.
    initialize(s.settings)
    worker.recover_interrupted(s.settings)
    assert s.state()['errorCode'] == 'INTERRUPTED' and s.counts() == (1, 35)
    assert not list(s.settings.jobs.rglob('recognition.wav'))
    s.client.post(s.route + '/retry').raise_for_status()
    resume = []
    s.before_call = lambda: resume.append(s.state()['recognition'])
    result = s.run()
    assert resume[0] == {'completed': 35, 'total': 40, 'percent': 87, 'resumeFrom': 36}
    assert resume[1]['etaSeconds'] == 24 and 'resumeFrom' not in resume[1]
    assert s.calls[36:] == list(range(36, 41))
    assert result['status'] == 'waiting_generation' and result['attempt'] == 1
    assert s.counts() == (0, 0) and s.client.get('/api/storage').json()['reserved'] == 0
    text = s.client.get('/api/assets/' + result['transcriptAssetId']).text
    assert text == '\n'.join(f'Приватный фрагмент {i}.' for i in range(1, 41))
    hits = [json.loads(r.message) for r in caplog.records if r.name == 'lecturevault.speech' and '"hit"' in r.message]
    assert [e['chunk'] for e in hits] == list(range(1, 36))
    assert all(e['attempt'] == e['payload_bytes'] == 0 for e in hits)


def test_roll_back_publication_keeps_all_paid_fragments_and_empty_reply(scenario, monkeypatch):
    s = scenario
    s.start()
    s.responses = [None, (200, {'text': ''}, {})]
    original = media.insert_job_transcript

    def abort(*args):
        original(*args)
        raise worker.JobError('TEST', 'Abort publication')

    with monkeypatch.context() as patch:
        patch.setattr(media, 'insert_job_transcript', abort)
        assert s.run()['errorCode'] == 'TEST'
    assert s.counts() == (1, 3) and not list((s.settings.data / 'assets').glob('*.txt'))
    s.client.post(s.route + '/retry').raise_for_status()
    result = s.run()
    assert s.calls == [1, 2, 3] and s.counts() == (0, 0)
    assert s.client.get('/api/assets/' + result['transcriptAssetId']).text == 'Приватный фрагмент 1.\nПриватный фрагмент 3.'


def test_cancel_during_retry_stops_before_next_post_and_releases_quota(scenario):
    s = scenario
    s.start()
    s.responses = [None, (503, {}, {'Retry-After': '20'})]

    def cancel():
        assert s.counts() == (1, 1) and s.state()['recognition']['retryNumber'] == 1
        s.client.post(s.route + '/cancel').raise_for_status()

    s.on_pause = cancel
    assert s.run()['status'] == 'cancelled'
    assert s.counts() == (0, 0) and s.calls == [1, 2]
    assert not list(s.settings.jobs.rglob('*.mp4')) and not list(s.settings.jobs.rglob('*.wav'))
    assert s.client.get('/api/storage').json()['reserved'] == 0


def test_no_access_or_partial_cache_sharing_across_users_and_courses(scenario):
    s = scenario
    s.start()
    original = s.route
    reject = (401, {'error': 'key'}, {})
    s.responses = [None, reject]
    assert s.run()['errorCode'] == 'STT_RESPONSE'
    login(s.client, 'reader')
    assert s.client.get(original).status_code == s.client.post(original + '/retry').status_code == 404
    login(s.client)
    share(s.client, s.course, 'editor')
    login(s.client, 'reader')
    assert s.client.post(original + '/retry').status_code == 403
    assert 'Приватный' not in s.client.get('/api/state').text
    s.start()
    s.responses = [(200, {'text': 'Чужой фрагмент'}, {}), reject]
    assert s.run()['errorCode'] == 'STT_RESPONSE' and s.calls == [1, 2, 1, 2]
    login(s.client)
    shared_course = s.course
    s.course = course(s.client, title='Другая папка')
    s.start()
    s.responses = [reject]
    assert s.run()['status'] == 'failed' and s.calls[-1] == 1
    s.course = shared_course
    s.start()  # A new matching upload within this author's course can resume.
    result = s.run()
    assert s.calls == [1, 2, 1, 2, 1, 2, 3]
    assert s.client.get('/api/assets/' + result['transcriptAssetId']).text.startswith('Приватный фрагмент 1.')


@pytest.mark.parametrize('change', ['audio', 'model', 'engine', 'split', 'language', 'format', 'bitrate', 'seconds'])
def test_partial_checkpoint_invalidates_on_processing_changes(scenario, monkeypatch, change):
    s = scenario
    if change == 'bitrate':
        monkeypatch.setenv('LV_STT_FORMAT', 'mp3')
    s.start()
    s.responses = [None, (403, {}, {})]
    assert s.run()['errorCode'] == 'STT_RESPONSE' and s.counts() == (1, 1)
    if change == 'audio':
        s.variant = 1
    elif change == 'model':
        monkeypatch.setenv('LV_STT_MODEL', 'different-model')
    elif change == 'engine':
        s.engine = 'b' * 64
    elif change == 'split':
        monkeypatch.setattr(transcript, 'SPLIT_VERSION', 'other')
    elif change == 'language':
        with connect(s.settings) as db:
            db.execute("UPDATE jobs SET payload=json_set(payload,'$.language','en') WHERE id=?", (s.id,))
    elif change == 'format':
        monkeypatch.setenv('LV_STT_FORMAT', 'mp3')
    elif change == 'bitrate':
        monkeypatch.setenv('LV_STT_BITRATE_KBPS', '96')
    else:
        monkeypatch.setenv('LV_STT_CHUNK_SECONDS', '30')
    s.client.post(s.route + '/retry').raise_for_status()
    assert s.run()['status'] == 'waiting_generation' and s.calls[2] == 1 and s.counts() == (0, 0)


def test_migration_and_retry_with_remuxed_upload(scenario):
    s = scenario
    s.start()
    # Simulate the previous production schema with an existing job and both assets.
    original = s.state()
    with connect(s.settings) as db:
        db.executescript('DROP TRIGGER forget_moved_speech; DROP TABLE speech_chunks; DROP TABLE speech_checkpoints;')
    initialize(s.settings)
    assert s.state() == original
    s.responses = [None, (401, {}, {})]
    assert s.run()['status'] == 'failed' and s.counts() == (1, 1)
    s.client.post(s.route + '/retry', files={'video': ('new.mp4', REMUXED)}).raise_for_status()
    assert s.state()['sourceAssetId'] != original['sourceAssetId']
    assert s.run()['status'] == 'waiting_generation'
    assert s.calls == [1, 2, 2, 3] and s.counts() == (0, 0)
    with connect(s.settings) as db:
        assert not db.execute('PRAGMA foreign_key_check').fetchall()


def test_legacy_conversion_reserves_space_before_any_charge_and_expires(scenario):
    s = scenario
    s.start()
    with connect(s.settings) as db:
        db.execute("""UPDATE jobs SET status='failed',payload=json_remove(payload,'$.temporaryVideo','$.videoExpiresAt')
                      WHERE id=?""", (s.id,))
    source = s.state()['sourceAssetId']
    route = '/api/storage/assets/' + source + '/archive'
    s.settings.user_quota = media.MAX_TRANSCRIPT_BYTES
    s.client.post(route).raise_for_status()
    worker.archive_video(s.settings, worker.claim_video_archive(s.settings))
    assert s.calls == [] and s.counts() == (0, 0)
    s.settings.user_quota *= 2
    s.responses = [None, (401, {}, {})]
    s.client.post(route).raise_for_status()
    worker.archive_video(s.settings, worker.claim_video_archive(s.settings))
    assert s.calls == [1, 2] and s.counts() == (1, 1)
    assert s.client.get('/api/storage').json()['reserved'] == media.MAX_TRANSCRIPT_BYTES
    with connect(s.settings) as db:
        db.execute('UPDATE speech_checkpoints SET expires=? WHERE job_id=?', (now() - 1, s.id))
    worker.expire_retry_videos(s.settings)
    assert s.counts() == (0, 0) and s.client.get('/api/storage').json()['reserved'] == 0
    assert s.client.get('/api/assets/' + source).status_code == 200


def test_expiry_and_permission_check_before_retry(scenario):
    s = scenario
    s.start()
    s.responses = [None, (429, {}, {})]
    s.on_pause = lambda: s.settings.stt_allowed_emails.clear()
    assert s.run()['errorCode'] == 'STT_FORBIDDEN' and s.calls == [1, 2] and s.counts() == (1, 1)
    assert s.client.post(s.route + '/retry').status_code == 403
    with connect(s.settings) as db:
        db.execute("UPDATE jobs SET payload=json_set(payload,'$.videoExpiresAt',?) WHERE id=?", (now() - 1, s.id))
    worker.expire_retry_videos(s.settings)
    assert s.counts() == (0, 0) and s.state()['retryNeedsVideo']


def test_broker_hard_deadline_includes_response_wait_and_reports_only_timings(scenario, monkeypatch):
    async def stalled(endpoint, key, fields, timing):
        for phase in ('connection.connect_tcp', 'connection.start_tls', 'http11.send_request_body'):
            await timing.trace(phase + '.started', {'Authorization': key})
            await timing.trace(phase + '.complete', {'request': fields})
        await timing.trace('http11.receive_response_headers.started', {'Authorization': key})
        await asyncio.sleep(5)

    monkeypatch.setattr(speech, 'send', stalled)
    monkeypatch.setattr(speech, 'STT_CHUNK_TIMEOUT', .02)
    body = speech.SpeechChunk(profile=scenario.settings.stt_endpoint.identity, language='ru',
                              audio=base64.b64encode(b'RIFF1234WAVEsecret-audio').decode())
    with pytest.raises(HTTPException) as error:
        asyncio.run(speech.transcribe_chunk(body))
    detail = error.value.detail
    assert detail['code'] == 'STT_TIMEOUT' and detail['retryable'] and detail['possiblyBilled']
    assert all(detail['metrics'][name] >= 0 for name in ('connect_ms', 'tls_ms', 'send_ms', 'wait_ms'))
    assert not any(secret in str(detail) for secret in ('private-speech-key', 'Authorization', body.audio))


def test_retry_after_date_backoff_and_overall_deadline(scenario, monkeypatch):
    assert 58 <= speech.retry_after(formatdate(time.time() + 60, usegmt=True)) <= 60
    assert speech.retry_after('bad') == speech.retry_after('-20') == 0
    assert speech.retry_after('999999999999999') > remote_speech.MAX_RETRY_DELAY
    assert all(4 * 2**i <= remote_speech.retry_delay(i + 1, 0) <= 5 * 2**i for i in range(3))
    s = scenario
    monkeypatch.setattr(media, 'SPEECH_RECOGNITION_TIMEOUT', remote_speech.ATTEMPT_TIMEOUT + transcript.STT_RPC_GRACE + 3)
    s.start()
    s.responses = [(503, {}, {'Retry-After': '60'})]
    assert s.run()['status'] == 'failed' and s.calls == [1]

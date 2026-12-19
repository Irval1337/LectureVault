import asyncio
import base64
from email import policy
from email.parser import BytesParser
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import threading
import wave

from fastapi import HTTPException
import pytest

from backend import transcript, worker
from runner import server, speech
from tests.test_api import course, env
from tests.test_cache import submit


@pytest.fixture
def upstream(monkeypatch, tmp_path):
    seen = []
    reply = {'status': 200, 'body': {'text': 'Расшифрован первый фрагмент.'}}

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            body = self.rfile.read(int(self.headers['content-length']))
            seen.append((self.path, self.headers, body))
            self.send_response(reply['status'])
            self.end_headers()
            self.wfile.write(json.dumps(reply['body']).encode())

        def log_message(self, *_):
            pass

    key = tmp_path / 'api-key'
    key.write_text('test-speech-key')
    monkeypatch.setattr(speech, 'API_KEY', key)
    with ThreadingHTTPServer(('127.0.0.1', 0), Handler) as server:
        base = f'http://127.0.0.1:{server.server_port}/v1'
        monkeypatch.setenv('LV_LOCAL_MODEL_BASES', base)
        monkeypatch.setenv('LV_STT_BASE_URL', base)
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        try:
            yield seen, reply
        finally:
            server.shutdown()
            thread.join()


def wav_bytes(pcm):
    output = io.BytesIO()
    with wave.open(output, 'wb') as sound:
        sound.setparams((1, 2, 16000, 0, 'NONE', 'not compressed'))
        sound.writeframes(pcm)
    return output.getvalue()


def test_media_restart_only_reclaims_abandoned_work(monkeypatch, tmp_path):
    monkeypatch.setattr(server, 'JOBS', tmp_path)
    directory = tmp_path / 'deadbeef-0000-4000-8000-0123456789ab'
    directory.mkdir()
    video = directory / 'lecture.mp4'
    video.touch()
    scratch = directory / '.speech-work-36f0'
    scratch.mkdir()
    with server.media_session():
        assert not scratch.exists() and video.exists()
        scratch.mkdir()
        with server.media_session():
            assert scratch.is_dir()
    with server.media_session():
        assert not scratch.exists() and video.exists()


@pytest.mark.parametrize(('frames', 'allowed'), [(16000, True), (16001, False)])
def test_recording_without_duration_still_enforces_limit(monkeypatch, tmp_path, frames, allowed):
    monkeypatch.setattr(transcript, 'MAX_VIDEO_SECONDS', 1)
    audio = tmp_path / 'audio.wav'

    def run(argv, **kwargs):
        if argv[0] == 'ffprobe':
            return '{"format":{}}'
        assert argv[argv.index('-t') + 1] == '2'
        audio.write_bytes(wav_bytes(b'\0\0' * frames))
        return ''

    monkeypatch.setattr(server, 'run', run)
    if allowed:
        assert server.normalize_audio(tmp_path, tmp_path / 'recording.webm', audio) == 1
    else:
        with pytest.raises(HTTPException) as error:
            server.normalize_audio(tmp_path, tmp_path / 'recording.webm', audio)
        assert error.value.detail['code'] == 'DURATION_LIMIT'


@pytest.mark.parametrize(('mode', 'language', 'model'), [('openrouter', 'ru', 'openai/whisper-large-v3'),
                                                         ('openai', 'auto', 'whisper-1')])
def test_speech_api_wire_formats(monkeypatch, upstream, mode, language, model):
    seen, _ = upstream
    monkeypatch.setenv('LV_STT_PROVIDER', mode)
    if mode == 'openrouter':
        monkeypatch.setenv('LV_STT_FORMAT', 'wav')
    endpoint = transcript.SpeechEndpoint.configured(mode)
    wav = wav_bytes(b'\x11\x01' * 1024)
    audio = base64.b64encode(wav).decode()
    result = asyncio.run(speech.transcribe_chunk(speech.SpeechChunk(profile=endpoint.identity, language=language, audio=audio)))
    assert result['text'] == 'Расшифрован первый фрагмент.'
    [(path, headers, raw)] = seen
    metrics = result['metrics']
    assert metrics['http_status'] == 200 and metrics['payload_bytes'] == len(raw) and metrics['body_sent']
    assert all(metrics[k] >= 0 for k in ('dns_ms', 'connect_ms', 'send_ms', 'wait_ms', 'read_ms', 'upstream_ms'))
    assert path == '/v1/audio/transcriptions' and headers['Authorization'] == 'Bearer test-speech-key'
    if mode == 'openrouter':
        assert json.loads(raw) == {'model': model, 'language': 'ru', 'input_audio': {'format': 'wav', 'data': audio}}
    else:
        message = BytesParser(policy=policy.default).parsebytes(
            ('Content-Type: ' + headers['Content-Type'] + '\r\n\r\n').encode() + raw)
        fields = {p.get_param('name', header='Content-Disposition'): p for p in message.iter_parts()}
        assert set(fields) == {'model', 'file'} and fields['model'].get_content().strip() == model
        assert fields['file'].get_filename() == 'audio.wav' and fields['file'].get_payload(decode=True) == wav


@pytest.mark.parametrize(('status', 'response', 'code'), [(402, {'error': 'private details'}, 'STT_RESPONSE'),
                                                           (429, {}, 'STT_RESPONSE'), (200, {}, 'STT_UNAVAILABLE')])
def test_speech_failure_sends_one_request(monkeypatch, upstream, status, response, code):
    seen, reply = upstream
    reply.update(status=status, body=response)
    monkeypatch.setenv('LV_STT_PROVIDER', 'openrouter')
    monkeypatch.setenv('LV_STT_FORMAT', 'wav')
    profile = transcript.SpeechEndpoint.configured('openrouter').identity
    body = speech.SpeechChunk(profile=profile, language='en', audio=base64.b64encode(wav_bytes(b'\0\0')).decode())
    with pytest.raises(HTTPException) as error:
        asyncio.run(speech.transcribe_chunk(body))
    assert error.value.detail['code'] == code and len(seen) == 1
    assert 'private details' not in error.value.detail['message'] and 'test-speech-key' not in str(error.value)


def test_remote_chunks_cache_and_authorization(env, monkeypatch, upstream):
    client, settings, author, _ = env
    seen, reply = upstream
    monkeypatch.setenv('LV_STT_PROVIDER', 'openrouter')
    monkeypatch.setattr(settings, 'stt_provider', 'openrouter')
    monkeypatch.setattr(settings, 'stt_allowed_emails', {author['email']})
    client.headers['X-LectureVault-STT'] = settings.stt_target
    monkeypatch.setenv('LV_STT_FORMAT', 'wav')
    monkeypatch.setenv('LV_STT_CHUNK_SECONDS', '15')
    cid = course(client)
    pcm = b'\x01\x00' * 16000 * 15 + b'\x02\x00' * 4000
    revoked = False

    def rpc(_settings, service, path, body, **_):
        if path == '/providers/status':
            return {'providers': [{'id': 'openai', 'connected': True}]}
        if path == '/transcribe':
            assert service == settings.media_url and body['prepareAudio'] and body['externalSpeech']
            (settings.jobs / body['jobId'] / 'recognition.wav').write_bytes(wav_bytes(pcm))
            return {'audioSha256': hashlib.sha256(pcm).hexdigest(), 'engineVersion': 'a' * 64}
        assert service == settings.providers_url and path == '/speech/transcribe'
        if revoked:
            settings.stt_allowed_emails = set()
        reply['body'] = {'text': f'Фрагмент Продолжение следует… номер {len(seen) + 1}. Продолжение следует...'}
        return asyncio.run(speech.transcribe_chunk(speech.SpeechChunk(**body)))

    monkeypatch.setattr(worker, 'rpc', rpc)

    def process(language='ru', before=None):
        jid = submit(client, cid, language)
        if before:
            before()
        worker.run_recognition(settings, worker.claim(settings, 'speech'))
        assert not (settings.jobs / jid / 'recognition.wav').exists()
        return client.get('/api/jobs/' + jid).json()

    first = process()
    assert first['status'] == 'waiting_generation' and len(seen) == 2
    assert client.get('/api/assets/' + first['transcriptAssetId']).text == 'Фрагмент номер 1.\nФрагмент номер 2.'
    restored_pcm = bytearray()
    for _, _, raw in seen:
        wav = base64.b64decode(json.loads(raw)['input_audio']['data'])
        with wave.open(io.BytesIO(wav)) as part:
            restored_pcm.extend(part.readframes(part.getnframes()))
    assert restored_pcm == pcm
    assert process()['transcriptReused'] and len(seen) == 2
    monkeypatch.setenv('LV_STT_MODEL', 'other-model')
    assert not process()['transcriptReused'] and len(seen) == 4
    old_base = transcript.SpeechEndpoint.configured('openrouter').base_url
    changed = process('en', before=lambda: monkeypatch.setenv('LV_STT_BASE_URL', old_base + '/new'))
    assert changed['errorCode'] == 'STT_CHANGED' and len(seen) == 4
    monkeypatch.setenv('LV_STT_BASE_URL', old_base)
    revoked = True
    stopped = process('en')
    assert stopped['errorCode'] == 'STT_FORBIDDEN' and len(seen) == 5
    assert 'transcriptAssetId' not in stopped


def test_remote_speech_skips_digital_silence_but_keeps_quiet_audio(monkeypatch):
    monkeypatch.setattr(transcript, 'STT_CHUNK_SECONDS', 1)
    pcm = b'\x00\x00' * transcript.PCM_RATE + b'\x01\x00' * transcript.PCM_RATE
    with wave.open(io.BytesIO(wav_bytes(pcm))) as stream:
        silent, quiet = transcript.wav_chunks(stream)
    assert silent == (None, 50)
    assert quiet[0].startswith(b'RIFF') and quiet[1] == 100


def test_wav_split_uses_pause_and_preserves_every_sample(monkeypatch):
    monkeypatch.setattr(transcript, 'STT_CHUNK_SECONDS', 2)
    rate = transcript.PCM_RATE
    loud = b'\x00\x40' * rate
    pcm = loud + loud[:rate] + b'\x00\x00' * (rate // 4) + loud
    with wave.open(io.BytesIO(wav_bytes(pcm))) as stream:
        chunks = list(transcript.wav_chunks(stream))
    assert len(chunks) == 2 and chunks[0][1] < chunks[1][1] == 100
    parts = []
    for data, _ in chunks:
        with wave.open(io.BytesIO(data)) as stream:
            parts.append(stream.readframes(stream.getnframes()))
    assert 1.5 * rate < len(parts[0]) // 2 < 1.75 * rate
    assert b''.join(parts) == pcm

import asyncio
import base64
import hashlib
import io
import json
from pathlib import Path
import shutil
import struct
import subprocess
import wave

from fastapi import HTTPException
import pytest

from backend import transcript
from backend.db import uid
from runner import server, speech
from tests.test_speech import upstream, wav_bytes

RATE = transcript.PCM_RATE
TURBO = 'openai/whisper-large-v3-turbo'


@pytest.fixture
def encoder(tmp_path, monkeypatch):
    if not shutil.which('ffmpeg'):
        pytest.skip('Install FFmpeg to exercise libmp3lame')
    directory = tmp_path / uid()
    directory.mkdir()
    monkeypatch.setattr(server, 'JOBS', tmp_path)

    def run(argv, *, cwd, timeout, file_size_limit):
        # Exercise the exact command on synthetic test data. The HTTPS suite
        # separately exercises the Landlock launcher in the real media image.
        assert cwd.parent == directory and cwd.name.startswith('.speech-work-')
        assert all(Path(argv[i]).parent == cwd for i in (argv.index('-i') + 1, -1))
        assert file_size_limit < 5_000_000 and timeout < transcript.STT_CHUNK_TIMEOUT
        subprocess.run(argv, check=True, cwd=cwd, timeout=timeout)

    monkeypatch.setattr(server, 'run', run)

    def encode(chunk, bitrate=64):
        result = server.encode_chunk(server.EncodeChunk(jobId=directory.name, start=chunk.start, frames=chunk.frames,
                                                        sha256=chunk.sha256, bitrate=bitrate))
        assert not list(directory.glob('.speech-work-*'))
        return result['audio']

    return directory / 'recognition.wav', encode


def test_mp3_exact_ranges_pause_tail_and_format(encoder, tmp_path):
    path, encode = encoder
    tone = struct.pack('<16h', *([8000] * 8 + [-8000] * 8)) * 1000
    # A pause just before the first cut, then continuous sound, then a short tail.
    pcm = tone * 14 + bytes(RATE) + tone * 16 + tone[:1102]
    path.write_bytes(wav_bytes(pcm))
    with wave.open(str(path)) as stream:
        digest, chunks = transcript.chunk_plan(stream, 15)
        assert digest == hashlib.sha256(pcm).hexdigest()
        assert len(chunks) == 3 and 14 * RATE < chunks[0].frames < 15 * RATE
        restored = b''.join(transcript.read_chunk(stream, c.start, c.frames, c.sha256) for c in chunks)
        assert restored == pcm
    decoded = bytearray()
    target = tmp_path / 'part.mp3'
    for chunk in chunks:
        target.write_bytes(base64.b64decode(encode(chunk, 48), validate=True))
        assert target.read_bytes()[:4] == b'\xff\xf3\x68\xc0'
        samples = subprocess.check_output(['ffmpeg', '-v', 'error', '-i', str(target), '-f', 's16le', 'pipe:1'])
        assert len(samples) == chunk.frames * 2
        decoded.extend(samples)
    # MP3 is lossy, but encoder delay/padding must not eat or shift any samples.
    assert len(decoded) == len(pcm)
    pause = decoded[28 * RATE + 500:29 * RATE - 500]
    assert max(abs(value) for value, in struct.iter_unpack('<h', pause)) < 500
    assert max(abs(value) for value, in struct.iter_unpack('<h', decoded[-1000:])) > 5000
    path.write_bytes(wav_bytes(bytes(len(pcm))))
    with pytest.raises(HTTPException) as changed:
        encode(chunks[0])
    assert changed.value.detail['code'] == 'AUDIO_CHANGED'
    assert not list(path.parent.glob('.speech-work-*'))


def test_turbo_mp3_wire_size_and_compatible_multipart(encoder, upstream, monkeypatch):
    path, encode = encoder
    seen, _ = upstream
    monkeypatch.setenv('LV_STT_PROVIDER', 'openrouter')
    monkeypatch.setenv('LV_STT_MODEL', TURBO)
    endpoint = transcript.SpeechEndpoint.configured('openrouter')
    assert (endpoint.format, endpoint.bitrate, endpoint.chunk_seconds) == ('mp3', 64, 180)
    pcm = b'\x00\x40\x00\xc0' * (RATE * 90)
    path.write_bytes(wav_bytes(pcm))
    with wave.open(str(path)) as stream:
        _, (chunk,) = transcript.chunk_plan(stream, endpoint.chunk_seconds)
    mp3 = encode(chunk)
    assert 1_920_000 <= len(mp3) < 1_930_000
    assert 3.98 < len(base64.b64encode(wav_bytes(pcm))) / len(mp3) < 4
    body = speech.SpeechChunk(profile=endpoint.identity, language='ru', audio=mp3)
    result = asyncio.run(speech.transcribe_chunk(body))
    payload = json.loads(seen[0][2])
    assert payload == {'model': TURBO, 'language': 'ru', 'input_audio': {'data': mp3, 'format': 'mp3'}}
    assert result['metrics']['payload_bytes'] == len(seen[0][2])
    monkeypatch.setenv('LV_STT_PROVIDER', 'openai')
    monkeypatch.setenv('LV_STT_FORMAT', 'mp3')
    body.profile = transcript.SpeechEndpoint.configured('openai').identity
    asyncio.run(speech.transcribe_chunk(body))
    assert b'filename="audio.mp3"' in seen[1][2] and b'Content-Type: audio/mpeg' in seen[1][2]
    assert base64.b64decode(mp3) in seen[1][2]
    body.audio = base64.b64encode(wav_bytes(pcm[:200])).decode()
    with pytest.raises(HTTPException) as invalid:
        asyncio.run(speech.transcribe_chunk(body))
    assert invalid.value.detail['code'] == 'INVALID_AUDIO' and len(seen) == 2


def test_profile_includes_wire_and_split_contract(monkeypatch):
    monkeypatch.setenv('LV_STT_MODEL', TURBO)
    endpoint = transcript.SpeechEndpoint.configured
    original = endpoint('openrouter').identity
    assert endpoint('openai').format == 'wav'
    for field, value in [('LV_STT_MODEL', 'other'), ('LV_STT_FORMAT', 'wav'), ('LV_STT_BITRATE_KBPS', '96'),
                         ('LV_STT_CHUNK_SECONDS', '120'), ('LV_STT_BASE_URL', 'https://speech.example.org/v1')]:
        with monkeypatch.context() as context:
            context.setenv(field, value)
            assert endpoint('openrouter').identity != original
    monkeypatch.setattr(transcript, 'SPLIT_VERSION', 'next')
    assert endpoint('openrouter').identity != original
    monkeypatch.setenv('LV_STT_MODEL', 'other')
    assert endpoint('openrouter').format == 'wav'


@pytest.mark.parametrize(('option', 'value'), [('FORMAT', 'ogg'), ('BITRATE_KBPS', '512'),
                                               ('CHUNK_SECONDS', '301'), ('CHUNK_SECONDS', '0')])
def test_reject_unsafe_encoding_parameters(monkeypatch, option, value):
    monkeypatch.setenv('LV_STT_' + option, value)
    with pytest.raises(ValueError):
        transcript.SpeechEndpoint.configured('openrouter')


def test_reject_truncated_pcm_before_first_charge():
    truncated = wav_bytes(b'\xff\x10' * RATE)[:-2]
    with wave.open(io.BytesIO(truncated)) as stream, pytest.raises(ValueError):
        transcript.chunk_plan(stream, 15)

"""One bounded external request per RPC. Only the provider broker has egress and the key."""
import asyncio
import base64
import binascii
from datetime import timezone
from email.utils import parsedate_to_datetime
import json
import math
import os
from pathlib import Path
import re
import socket
import ssl
import time
from typing import Literal

import httpx
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from backend.providers import valid_api_key
from backend.transcript import MAX_WAV_BYTES, PCM_RATE, STT_CHUNK_TIMEOUT, SpeechEndpoint, mp3_header, mp3_limit
from . import compatible
from .common import auth, fail

router = APIRouter(dependencies=[Depends(auth)])
API_KEY = Path('/run/lv-stt/api-key')
MAX_REPLY = 1_000_000
TEMPORARY = {408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 529}


class SpeechChunk(BaseModel):
    profile: str = Field(pattern=r'^[0-9a-f]{64}$')
    language: Literal['ru', 'en', 'auto']
    audio: str = Field(min_length=1, max_length=4 * ((MAX_WAV_BYTES + 2) // 3))


def configuration():
    provider = os.getenv('LV_STT_PROVIDER', 'local')
    if provider not in ('openrouter', 'openai'):
        fail('STT_DISABLED', 'Внешнее распознавание отключено.')
    try:
        endpoint = SpeechEndpoint.configured(provider)
    except ValueError:
        fail('STT_CONFIG', 'Проверьте настройки сервиса распознавания на сервере.')
    compatible.normalize(endpoint.base_url)
    try:
        with API_KEY.open(encoding='ascii') as file:
            key = file.read(514).strip()
    except (OSError, UnicodeError):
        key = ''
    if not key or not valid_api_key('openai', key):
        fail('STT_KEY', 'Администратору нужно настроить ключ распознавания.')
    return endpoint, key


class Timings:
    """Only numbers cross the RPC boundary. Never retain trace info (headers, URLs, data)."""
    phases = {'connect_tcp': 'connect_ms', 'start_tls': 'tls_ms', 'send_request_body': 'send_ms',
              'receive_response_headers': 'wait_ms', 'receive_response_body': 'read_ms'}

    def __init__(self):
        self.start = time.monotonic()
        self.pending = {}
        self.values = {}
        self.sent = False
        self.status = None

    async def trace(self, name, _info):
        _, phase, event = name.rsplit('.', 2)
        metric = self.phases.get(phase)
        if not metric:
            return
        if event == 'started':
            self.pending[metric] = time.monotonic()
        elif metric in self.pending:
            self.values[metric] = elapsed_ms(self.pending.pop(metric))
            if phase == 'send_request_body' and event == 'complete':
                self.sent = True

    def snapshot(self):
        return {**self.values, **{k: elapsed_ms(v) for k, v in self.pending.items()},
                'upstream_ms': elapsed_ms(self.start), 'http_status': self.status, 'body_sent': self.sent}


def elapsed_ms(start):
    return round((time.monotonic() - start) * 1000, 1)


def retry_after(value):
    if not value:
        return 0
    value = value.strip()
    if value.isascii() and value.isdigit():
        # Do not parse an unbounded integer. Huge values must still prevent an early retry.
        return int(value) if len(value) <= 10 else 10**10
    try:
        date = parsedate_to_datetime(value)
        if not date.tzinfo:
            date = date.replace(tzinfo=timezone.utc)
        return max(0, math.ceil(date.timestamp() - time.time()))
    except (ValueError, TypeError, OverflowError, OSError):
        pass
    return 0


async def permanent_rejection(response):
    """Some compatible services signal exhausted credit or invalid models as 429/5xx."""
    if response.headers.get('content-encoding', 'identity').lower() not in ('', 'identity'):
        return False
    data = bytearray()
    async for block in response.aiter_raw():
        data.extend(block[:8192 - len(data)])
        if len(data) >= 8192:
            break
    # Inspect locally only. Never forward or log an upstream error string.
    message = data.decode(errors='ignore').lower().replace('_', ' ')
    return compatible.quota_error(message) or bool(re.search(
        r'quota exceeded|billing (?:error|hard limit)|payment required|not enough (?:credits?|balance)|'
        r'insufficient funds|balance (?:is )?too low|credits? exhausted|invalid (?:api key|model)|'
        r'unsupported (?:model|format)|model not found|model (?:is )?not supported|'
        r'"code"\s*:\s*"?(?:400|401|402|403|404|413|422)\b', message))


async def transcription_error(response):
    status = response.status_code
    messages = {
        401: 'Проверьте ключ распознавания.',
        402: 'Проверьте баланс сервиса распознавания.',
        403: 'Проверьте права ключа распознавания.',
        404: 'Проверьте адрес и модель распознавания.',
        413: 'Фрагмент превышает лимит сервиса распознавания.',
        429: 'Достигнут лимит запросов или баланса сервиса распознавания.',
    }
    retryable = status in TEMPORARY
    if retryable:
        try:
            # A slow or truncated error body must not mask the HTTP status or Retry-After.
            async with asyncio.timeout(3):
                retryable = not await permanent_rejection(response)
        except (httpx.RequestError, TimeoutError):
            pass
    message = messages.get(status, 'Сервис распознавания отклонил запрос.')
    raise HTTPException(422, {'code': 'STT_RESPONSE', 'message': f'HTTP {status}. {message}',
                              'errorType': f'HTTP_{status}', 'retryable': retryable,
                              'retryAfter': retry_after(response.headers.get('retry-after')),
                              'possiblyBilled': status in (408, 504, 524)})


def request_fields(body, endpoint):
    try:
        audio = base64.b64decode(body.audio, validate=True)
    except (binascii.Error, ValueError):
        fail('INVALID_AUDIO', 'Некорректный звуковой фрагмент.')
    frames = PCM_RATE * endpoint.chunk_seconds
    if endpoint.format == 'mp3':
        valid = len(audio) <= mp3_limit(frames, endpoint.bitrate) and mp3_header(audio)
        mime = 'audio/mpeg'
    else:
        valid = len(audio) <= frames * 2 + 44 and audio[:4] == b'RIFF' and audio[8:12] == b'WAVE'
        mime = 'audio/wav'
    if not valid:
        fail('INVALID_AUDIO', 'Недопустимый размер или формат звукового фрагмента.')
    fields = {'model': endpoint.model}
    if body.language != 'auto':
        fields['language'] = body.language
    if endpoint.provider == 'openrouter':
        return {'json': {**fields, 'input_audio': {'format': endpoint.format, 'data': body.audio}}}
    return {'data': fields, 'files': {'file': ('audio.' + endpoint.format, audio, mime)}}


async def send(endpoint, key, fields, timing):
    dns = time.monotonic()
    try:
        url, headers, extensions = await asyncio.to_thread(compatible.pinned_target, endpoint.base_url, 'audio/transcriptions')
    finally:
        timing.values['dns_ms'] = elapsed_ms(dns)
    headers['Authorization'] = 'Bearer ' + key
    extensions['trace'] = timing.trace
    # Compatible endpoints may run on slow local CPUs; preserve their read budget.
    timeout = httpx.Timeout(connect=5, write=40 if endpoint.format == 'mp3' else STT_CHUNK_TIMEOUT,
                            read=65 if endpoint.provider == 'openrouter' else STT_CHUNK_TIMEOUT, pool=5)
    async with httpx.AsyncClient(timeout=timeout, trust_env=False, follow_redirects=False) as client:
        request = client.build_request('POST', url, headers=headers, extensions=extensions, **fields)
        timing.values['payload_bytes'] = int(request.headers['content-length'])
        response = await client.send(request, stream=True)
        try:
            timing.status = response.status_code
            if response.status_code != 200:
                await transcription_error(response)
            if response.headers.get('content-encoding', 'identity').lower() not in ('', 'identity'):
                fail('STT_RESPONSE', 'Неожиданное сжатие ответа сервиса распознавания.')
            data = bytearray()
            async for block in response.aiter_raw():
                if len(data) + len(block) > MAX_REPLY:
                    fail('STT_LIMIT', 'Ответ сервиса распознавания превысил лимит.')
                data.extend(block)
        finally:
            await response.aclose()
    reply = json.loads(data)
    if not isinstance(reply, dict) or not isinstance(reply.get('text'), str) or 'error' in reply:
        raise ValueError('Missing transcription')
    text = reply['text'].strip()
    text.encode('utf-8')  # Reject unpaired surrogates before FastAPI serializes the RPC response.
    return text


def transient_network_error(error):
    cause = error
    while cause:
        if isinstance(cause, ssl.SSLCertVerificationError):
            return False
        if isinstance(cause, socket.gaierror):
            return cause.errno == socket.EAI_AGAIN
        cause = cause.__cause__
    return isinstance(error, (httpx.TimeoutException, httpx.NetworkError, httpx.RemoteProtocolError,
                              ConnectionError, TimeoutError))


@router.post('/speech/transcribe')
async def transcribe_chunk(body: SpeechChunk):
    endpoint, key = configuration()
    if body.profile != endpoint.identity:
        fail('STT_CHANGED', 'Настройки распознавания изменились. Проверьте конфигурацию сервера.')
    timing = Timings()
    try:
        # httpx limits inactivity per I/O, not wall time. Bound DNS and trickling replies too.
        async with asyncio.timeout(STT_CHUNK_TIMEOUT):
            text = await send(endpoint, key, request_fields(body, endpoint), timing)
        return {'text': text, 'metrics': timing.snapshot()}
    except HTTPException as error:
        error.detail['metrics'] = timing.snapshot()
        error.detail.setdefault('possiblyBilled', timing.status == 200)
        raise
    except (ValueError, httpx.RequestError, OSError, RecursionError) as error:
        timed_out = isinstance(error, (httpx.TimeoutException, TimeoutError))
        code = 'STT_TIMEOUT' if timed_out else 'STT_UNAVAILABLE'
        message = ('Истекло время ожидания сервиса распознавания.' if timed_out else
                   'Не удалось получить расшифровку. Проверьте адрес и модель сервиса.')
        raise HTTPException(422, {'code': code, 'message': message, 'errorType': type(error).__name__,
                                  'retryable': transient_network_error(error),
                                  'possiblyBilled': timing.sent or timing.status == 200 or isinstance(
                                      error, (httpx.ReadTimeout, httpx.ReadError)),
                                  'metrics': timing.snapshot()}) from None

"""Operator-configured speech API. Only the provider broker has egress and the key."""
import base64
import binascii
import json
import os
from pathlib import Path
import time
from typing import Literal

import httpx
from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field

from backend.providers import valid_api_key
from backend.transcript import MAX_WAV_BYTES, STT_CHUNK_TIMEOUT, SpeechEndpoint
from . import compatible
from .common import auth, fail

router = APIRouter(dependencies=[Depends(auth)])
API_KEY = Path('/run/lv-stt/api-key')
MAX_REPLY = 1_000_000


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
        fail('STT_CONFIG', 'Проверьте LV_STT_BASE_URL и LV_STT_MODEL на сервере.')
    compatible.normalize(endpoint.base_url)
    try:
        with API_KEY.open(encoding='ascii') as file:
            key = file.read(514).strip()
    except (OSError, UnicodeError):
        key = ''
    if not key or not valid_api_key('openai', key):
        fail('STT_KEY', 'Администратору нужно настроить ключ распознавания.')
    return endpoint, key


def transcription_error(status):
    messages = {
        401: 'Проверьте ключ распознавания.',
        402: 'Проверьте баланс сервиса распознавания.',
        403: 'Проверьте права ключа распознавания.',
        404: 'Проверьте адрес и модель распознавания.',
        413: 'Фрагмент превышает лимит сервиса распознавания.',
        429: 'Достигнут лимит запросов или баланса сервиса распознавания.',
    }
    fail('STT_RESPONSE', f'HTTP {status}. ' + messages.get(status, 'Сервис распознавания отклонил запрос.'))


@router.post('/speech/transcribe')
def transcribe_chunk(body: SpeechChunk):
    endpoint, key = configuration()
    if body.profile != endpoint.identity:
        fail('STT_CHANGED', 'Настройки распознавания изменились. Проверьте конфигурацию сервера.')
    try:
        audio = base64.b64decode(body.audio, validate=True)
    except (binascii.Error, ValueError):
        fail('INVALID_AUDIO', 'Некорректный звуковой фрагмент.')
    if len(audio) > MAX_WAV_BYTES or audio[:4] != b'RIFF' or audio[8:12] != b'WAVE':
        fail('INVALID_AUDIO', 'Некорректный WAV-фрагмент.')
    fields = {'model': endpoint.model}
    if body.language != 'auto':
        fields['language'] = body.language
    if endpoint.provider == 'openrouter':
        request = {'json': {**fields, 'input_audio': {'format': 'wav', 'data': body.audio}}}
    else:
        request = {'data': fields, 'files': {'file': ('audio.wav', audio, 'audio/wav')}}
    try:
        url, headers, extensions = compatible.pinned_target(endpoint.base_url, 'audio/transcriptions')
        headers['Authorization'] = 'Bearer ' + key
        deadline = time.monotonic() + STT_CHUNK_TIMEOUT
        with httpx.Client(timeout=httpx.Timeout(STT_CHUNK_TIMEOUT, connect=5), trust_env=False, follow_redirects=False) as client:
            with client.stream('POST', url, headers=headers, extensions=extensions, **request) as response:
                if response.status_code != 200:
                    transcription_error(response.status_code)
                if response.headers.get('content-encoding', 'identity').lower() not in ('', 'identity'):
                    fail('STT_RESPONSE', 'Неожиданное сжатие ответа сервиса распознавания.')
                data = bytearray()
                for block in response.iter_raw():
                    if len(data) + len(block) > MAX_REPLY or time.monotonic() > deadline:
                        fail('STT_LIMIT', 'Ответ сервиса распознавания превысил лимит.')
                    data.extend(block)
        reply = json.loads(data)
        if not isinstance(reply, dict) or not isinstance(reply.get('text'), str) or 'error' in reply:
            raise ValueError('Missing transcription')
        return {'text': reply['text'].strip()}
    except httpx.TimeoutException:
        fail('STT_TIMEOUT', 'Истекло время ожидания сервиса распознавания.')
    except (ValueError, httpx.RequestError, OSError):
        fail('STT_UNAVAILABLE', 'Не удалось получить расшифровку. Проверьте адрес и модель сервиса.')

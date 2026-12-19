"""Worker-side, serial and resumable external speech recognition."""
import base64
import json
import logging
import random
from time import monotonic, sleep
import wave

from .db import connect, now
from .job_state import JobError
from .media import (MAX_TRANSCRIPT_BYTES, MAX_TRANSCRIPT_CHARS, RETRY_VIDEO_TTL,
                    check_transcript_quota, regular_upload, transcript_actor)
from .transcript import (PCM_RATE, STT_CHUNK_TIMEOUT, STT_ENCODE_TIMEOUT, STT_RETRIES,
                         STT_RPC_GRACE, chunk_plan, read_chunk, wav_audio)

log = logging.getLogger('lecturevault.speech')
MAX_RETRY_DELAY = 120  # Do not monopolize the single recognition lane on a long rate limit.
ATTEMPT_TIMEOUT = STT_CHUNK_TIMEOUT + STT_RPC_GRACE


def open_checkpoint(settings, job, key, chunks):
    """Scope incomplete work more narrowly than the complete, content-addressed TXT cache."""
    with connect(settings) as db:
        db.execute('BEGIN IMMEDIATE')
        actor = transcript_actor(db, job, external_settings=settings)
        scope = (job['courseId'], actor.authorized, *key)
        match = 'course_id=? AND actor_id=? AND audio_sha256=? AND language=? AND engine=?'
        db.execute(f'DELETE FROM speech_checkpoints WHERE job_id=? AND NOT ({match})', (job['id'], *scope))
        reserve = 0 if job.get('temporaryVideo') else MAX_TRANSCRIPT_BYTES
        expires = job.get('videoExpiresAt') or now() + RETRY_VIDEO_TTL
        db.execute('''INSERT INTO speech_checkpoints(job_id,course_id,actor_id,audio_sha256,language,engine,extra_reserve,expires)
                      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(job_id) DO UPDATE SET expires=excluded.expires,
                      extra_reserve=excluded.extra_reserve,progress=NULL''', (job['id'], *scope, reserve, expires))
        if reserve:
            check_transcript_quota(db, settings, actor)
        # A fresh upload by the same actor in the same course can also resume a
        # retained failure. Never share unfinished text between users or courses.
        db.execute(f'''INSERT OR IGNORE INTO speech_chunks(job_id,position,pcm_sha256,text)
            SELECT ?,position,pcm_sha256,text FROM speech_chunks JOIN speech_checkpoints USING(job_id)
            WHERE {match} AND job_id<>? AND expires>?''', (job['id'], *scope, job['id'], now()))
        saved = {}
        for row in db.execute('SELECT * FROM speech_chunks WHERE job_id=? ORDER BY position', (job['id'],)):
            index = row['position']
            if 1 <= index <= len(chunks) and row['pcm_sha256'] == chunks[index - 1].sha256:
                saved[index] = row['text']
        return saved


class Progress:
    def __init__(self, chunks, saved):
        self.chunks = chunks
        self.completed = 0
        self.total_frames = sum(c.frames for c in chunks)
        self.remaining = sum(c.frames for i, c in enumerate(chunks, 1) if not c.silent and i not in saved)
        self.measured = 0
        self.elapsed = 0
        self.resume_from = next((i for i in range(1, len(chunks) + 1) if i not in saved), None)

    def advance(self, seconds=None):
        chunk = self.chunks[self.completed]
        self.completed += 1
        if seconds is not None:  # Cache hits and digital silence do not measure network speed.
            self.measured += chunk.frames
            self.elapsed += seconds
            self.remaining -= chunk.frames

    def snapshot(self):
        end = self.chunks[self.completed].start if self.completed < len(self.chunks) else self.total_frames
        result = {'completed': self.completed, 'total': len(self.chunks), 'percent': end * 100 // self.total_frames}
        if self.resume_from and self.resume_from > 1 and self.completed < self.resume_from:
            result['resumeFrom'] = self.resume_from
        if self.measured and self.remaining:
            result['etaSeconds'] = max(1, round(self.elapsed * self.remaining / self.measured))
        return result


def publish(settings, job, progress, *, text=None, retry=None):
    """Commit text (including an empty successful reply) and its progress atomically."""
    snapshot = progress.snapshot()
    if retry:
        snapshot.update(retry)
    with connect(settings) as db:
        db.execute('BEGIN IMMEDIATE')
        transcript_actor(db, job, external_settings=settings)
        updated = db.execute('UPDATE speech_checkpoints SET progress=? WHERE job_id=?',
                             (json.dumps(snapshot), job['id']))
        if not updated.rowcount:
            raise JobError('STT_INTERRUPTED', 'Не удалось сохранить прогресс распознавания.')
        if text is not None:
            position = progress.completed
            db.execute('INSERT OR REPLACE INTO speech_chunks(job_id,position,pcm_sha256,text) VALUES (?,?,?,?)',
                       (job['id'], position, progress.chunks[position - 1].sha256, text))


def log_attempt(job, endpoint, progress, attempt, start, *, cache='miss', metrics=None, error=None,
                delay=None, encode_ms=None, chunk_start=None):
    end = monotonic()
    chunk = progress.chunks[progress.completed]
    details = error.details if error else {}
    metrics = metrics or details.get('metrics', {})
    event = {'event': 'stt_chunk', 'job_id': job['id'], 'chunk': progress.completed + 1,
             'chunks': len(progress.chunks), 'audio_seconds': round(chunk.frames / PCM_RATE, 4),
             'format': endpoint.format, 'bitrate_kbps': endpoint.bitrate or None, 'attempt': attempt, 'cache': cache,
             'encode_ms': encode_ms, 'total_ms': round((end - start) * 1000, 1), 'retry_seconds': delay,
             'chunk_ms': round((end - (chunk_start if chunk_start is not None else start)) * 1000, 1),
             'error_type': details.get('errorType', error.code) if error else None,
             'possibly_billed': bool(details.get('possiblyBilled'))}
    # Do not log arbitrary runner/provider response fields, text or exception messages.
    for name in ('dns_ms', 'connect_ms', 'tls_ms', 'send_ms', 'wait_ms', 'read_ms', 'upstream_ms',
                 'http_status', 'body_sent', 'payload_bytes'):
        value = metrics.get(name)
        event[name] = value if isinstance(value, (int, float)) else (0 if name == 'payload_bytes' else None)
    log.info('%s', json.dumps(event, separators=(',', ':')))


def check_active(settings, job):
    with connect(settings) as db:
        transcript_actor(db, job, external_settings=settings)


def check_budget(deadline, timeout):
    # Leave room for internal connect/write in addition to the RPC read timeout.
    if monotonic() + timeout + STT_RPC_GRACE > deadline:
        raise JobError('STT_TIMEOUT', 'Истекло время распознавания записи.')


def retry_delay(number, retry_after):
    base = 4 * 2 ** (number - 1)
    return max(retry_after, round(base + random.uniform(0, base / 4), 3))


def wait_for_retry(settings, job, progress, number, delay, possibly_billed):
    wake_at = monotonic() + delay
    publish(settings, job, progress, retry={'retryNumber': number, 'retryLimit': STT_RETRIES,
            'retryAt': now() + round(delay * 1000), 'possiblyBilled': possibly_billed})
    while (remaining := wake_at - monotonic()) > 0:
        sleep(min(remaining, .5))
        check_active(settings, job)
    publish(settings, job, progress)


def encode(settings, rpc, job, stream, endpoint, chunk):
    if endpoint.format == 'mp3':
        response = rpc(settings, settings.media_url, '/speech/encode', {
            'jobId': job['id'], 'start': chunk.start, 'frames': chunk.frames,
            'sha256': chunk.sha256, 'bitrate': endpoint.bitrate,
        }, timeout=STT_ENCODE_TIMEOUT + STT_RPC_GRACE)
        return response['audio']
    try:
        pcm = read_chunk(stream, chunk.start, chunk.frames, chunk.sha256)
    except (OSError, EOFError, ValueError, wave.Error):
        raise JobError('AUDIO_CHANGED', 'Не удалось прочитать подготовленный звуковой фрагмент.') from None
    return base64.b64encode(wav_audio(pcm)).decode('ascii')


def request_chunk(settings, rpc, job, endpoint, language, stream, progress, deadline):
    chunk_start = start = monotonic()
    try:
        check_active(settings, job)
        check_budget(deadline, ATTEMPT_TIMEOUT)
        encode_start = monotonic()
        audio = encode(settings, rpc, job, stream, endpoint, progress.chunks[progress.completed])
    except JobError as error:
        log_attempt(job, endpoint, progress, 0, start, error=error)
        raise
    encode_ms = round((monotonic() - encode_start) * 1000, 1)
    body = {'audio': audio, 'language': language, 'profile': endpoint.identity}
    ambiguous = 0
    for attempt in range(1, STT_RETRIES + 2):
        try:
            check_active(settings, job)
            check_budget(deadline, ATTEMPT_TIMEOUT)
            result = rpc(settings, settings.providers_url, '/speech/transcribe', body, timeout=ATTEMPT_TIMEOUT)
            if not isinstance(result.get('text'), str):
                raise JobError('STT_RESPONSE', 'Сервис распознавания вернул некорректный ответ.')
        except JobError as error:
            ambiguous += bool(error.details.get('possiblyBilled'))
            delay = None
            if (error.details.get('retryable') and attempt <= STT_RETRIES
                    and ambiguous <= settings.stt_ambiguous_retries):
                proposed = retry_delay(attempt, error.details.get('retryAfter', 0))
                if proposed <= MAX_RETRY_DELAY and monotonic() + proposed + ATTEMPT_TIMEOUT + STT_RPC_GRACE <= deadline:
                    delay = proposed
            log_attempt(job, endpoint, progress, attempt, start, error=error, delay=delay,
                        encode_ms=encode_ms, chunk_start=chunk_start)
            if delay is None:
                if ambiguous:
                    raise JobError(error.code, error.message + ' Сервис мог принять последний фрагмент. '
                                   'При повторе возможна повторная оплата этого фрагмента.') from None
                raise
            wait_for_retry(settings, job, progress, attempt, delay, bool(ambiguous))
            start, encode_ms = monotonic(), None
        else:
            log_attempt(job, endpoint, progress, attempt, start, metrics=result.get('metrics'),
                        encode_ms=encode_ms, chunk_start=chunk_start)
            return result['text'].strip()


def remote_transcript(settings, rpc, job, endpoint, key, deadline):
    path = settings.jobs / job['id'] / 'recognition.wav'
    if not regular_upload(path, settings.jobs):
        raise JobError('FILE_MISSING', 'Подготовленная звуковая дорожка недоступна.')
    try:
        with wave.open(str(path), 'rb') as stream:
            digest, chunks = chunk_plan(stream, endpoint.chunk_seconds)
            if digest != key[0]:
                raise JobError('AUDIO_CHANGED', 'Подготовленная звуковая дорожка изменилась.')
            saved = open_checkpoint(settings, job, key, chunks)
            progress = Progress(chunks, saved)
            parts = []
            length = 0
            for position, chunk in enumerate(chunks, 1):
                start = monotonic()
                measured = None
                if position in saved or chunk.silent:
                    text = saved.get(position, '')
                    log_attempt(job, endpoint, progress, 0, start, cache='hit' if position in saved else 'silence')
                else:
                    if position == 1 or position - 1 in saved:
                        publish(settings, job, progress)
                    text = request_chunk(settings, rpc, job, endpoint, key[1], stream, progress, deadline)
                    measured = monotonic() - start
                if text:
                    length += len(text) + bool(parts)
                    if length > MAX_TRANSCRIPT_CHARS:
                        raise JobError('TRANSCRIPT_LIMIT', 'Расшифровка слишком большая.')
                    parts.append(text)
                progress.advance(measured)
                if position not in saved:
                    publish(settings, job, progress, text=text)
            return '\n'.join(parts)
    except (OSError, EOFError, ValueError, wave.Error):
        raise JobError('INVALID_AUDIO', 'Не удалось прочитать подготовленную звуковую дорожку.') from None

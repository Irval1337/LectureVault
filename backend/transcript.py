"""Speech formats shared by the worker, media runner and provider broker."""
from dataclasses import dataclass
import hashlib
import io
import json
import os
from pathlib import Path
import re
import struct
import tempfile
from urllib.parse import urlsplit
import wave

MAX_VIDEO_SECONDS = 3 * 3600
AUDIO_NORMALIZATION_TIMEOUT = 450
SPEECH_RECOGNITION_TIMEOUT = 5400
PCM_RATE = 16000
STT_CHUNK_SECONDS = 180
STT_CHUNK_TIMEOUT = 120
MAX_WAV_BYTES = PCM_RATE * 2 * STT_CHUNK_SECONDS + 44


@dataclass(frozen=True)
class SpeechEndpoint:
    provider: str
    base_url: str
    model: str

    @classmethod
    def configured(cls, provider):
        from .providers import valid_model
        defaults = {
            'openrouter': ('https://openrouter.ai/api/v1', 'openai/whisper-large-v3'),
            'openai': ('https://api.openai.com/v1', 'whisper-1'),
        }
        base, model = defaults[provider]
        base = (os.getenv('LV_STT_BASE_URL') or base).strip().rstrip('/')
        model = (os.getenv('LV_STT_MODEL') or model).strip()
        try:
            url = urlsplit(base)
            valid = (url.scheme in ('http', 'https') and url.hostname and not url.username
                     and not url.password and not url.query and not url.fragment)
        except ValueError:
            valid = False
        if not valid or not valid_model(model):
            raise ValueError('Configure LV_STT_BASE_URL and LV_STT_MODEL')
        return cls(provider, base, model)

    @property
    def destination(self):
        return hashlib.sha256(self.base_url.encode()).hexdigest()

    @property
    def identity(self):
        values = ['wav-stt-v2', self.provider, self.base_url, self.model, PCM_RATE, STT_CHUNK_SECONDS]
        return hashlib.sha256(json.dumps(values).encode()).hexdigest()


def pcm_fingerprint(stream):
    frames = stream.getnframes()
    if ((stream.getnchannels(), stream.getframerate(), stream.getsampwidth()) != (1, PCM_RATE, 2)
            or not 0 < frames <= MAX_VIDEO_SECONDS * PCM_RATE):
        raise ValueError('Invalid PCM format or duration')
    digest = hashlib.sha256()
    remaining = frames
    while remaining:
        chunk = stream.readframes(min(remaining, 32768))
        if not chunk or len(chunk) % 2:
            raise ValueError('Incomplete PCM data')
        digest.update(chunk)
        remaining -= len(chunk) // 2
    return digest.hexdigest(), frames / PCM_RATE


def pause_boundary(pcm):
    """Prefer the last quiet 120 ms in the final three seconds of mono PCM16."""
    frames = len(pcm) // 2
    window = PCM_RATE * 120 // 1000
    start = max(frames // 2, frames - 3 * PCM_RATE)
    for end in range(frames, start + window - 1, -window // 2):
        samples = struct.iter_unpack('<h', pcm[(end - window) * 2:end * 2])
        if sum(value * value for value, in samples) <= window * 200 ** 2:
            return end if end == frames else end - window // 2
    return frames


def wav_chunks(stream):
    """Yield playable WAV chunks and progress. None marks a wholly silent PCM chunk."""
    while pcm := stream.readframes(PCM_RATE * STT_CHUNK_SECONDS):
        if stream.tell() < stream.getnframes():
            boundary = pause_boundary(pcm)
            stream.setpos(stream.tell() - len(pcm) // 2 + boundary)
            pcm = pcm[:boundary * 2]
        percent = stream.tell() * 100 // stream.getnframes()
        # Skip only digital silence. A volume threshold would drop quiet speech.
        if pcm.count(0) == len(pcm):
            yield None, percent
            continue
        output = io.BytesIO()
        with wave.open(output, 'wb') as part:
            part.setparams((1, 2, PCM_RATE, 0, 'NONE', 'not compressed'))
            part.writeframes(pcm)
        yield output.getvalue(), percent


def write_progress(directory, percent):
    with tempfile.NamedTemporaryFile(dir=directory, delete=False) as marker:
        marker.write(str(percent).encode())
    Path(marker.name).replace(directory / 'recognition.progress')


def normalized(line):
    return ' '.join(re.findall(r'\w+', line.casefold().replace('ё', 'е')))


# Whisper can insert a subtitle anywhere in a chunk, even after an unpunctuated
# phrase. Keep quotations and ordinary speech such as «продолжение следует из …».
_SUBTITLE = re.compile(
    r'(?<![^\s.!?…])продолжение\s+следует\b'
    r'(?:(?:[^\S\r\n]*[.…!])+|(?=[^\S\r\n]*(?:\r?$|продолжение\s+следует\b)))',
    re.IGNORECASE | re.MULTILINE,
)


def strip_subtitles(text):
    # A chunk boundary can even fall between the two words of the subtitle.
    parts = _SUBTITLE.split(text)
    if len(parts) == 1:
        return text
    kept = []
    for index, part in enumerate(parts):
        if index:
            part = part.lstrip(' \t\xa0')
        if index < len(parts) - 1:
            part = part.rstrip(' \t\xa0')
        if not part:
            continue
        if index and (not kept or kept[-1].endswith(('\r', '\n'))):
            # Drop the line break only if the removed subtitle occupied a whole line.
            part = part.removeprefix('\r').removeprefix('\n')
        elif index and not part.startswith(('\r', '\n')):
            kept.append(' ')
        if part:
            kept.append(part)
    return ''.join(kept)


def clean_transcript(text):
    lines = []
    repetitions = []
    previous = ''

    def flush():
        if len(repetitions) >= 4:
            lines.append(repetitions[0])
        else:
            lines.extend(repetitions)
        repetitions.clear()

    for line in strip_subtitles(text).splitlines(keepends=True):
        phrase = normalized(line)
        if (phrase.startswith(('редактор субтитров а синецк', 'редактор субтитров а сухиашвили',
                               'корректор а сухиашвили'))
                and (len(phrase.split()) <= 12 or phrase.count('корректор') > 1)):
            continue
        if phrase and phrase == previous:
            repetitions.append(line)
        else:
            flush()
            repetitions.append(line)
            previous = phrase
    flush()
    return ''.join(lines)

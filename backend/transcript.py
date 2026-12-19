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
MAX_CHUNK_SECONDS = 300
MAX_WAV_BYTES = PCM_RATE * 2 * MAX_CHUNK_SECONDS + 44
MP3_BITRATES = (32, 48, 64, 80, 96, 128)
STT_ENCODE_TIMEOUT = 45
STT_CHUNK_TIMEOUT = 120  # Hard limit on ONE external attempt, including upload.
STT_RPC_GRACE = 15
STT_RETRIES = 3
SPLIT_VERSION = 'pcm16-pause120ms-v1'


def mp3_limit(frames, bitrate):
    # CBR plus the seek header, encoder delay and whole MP3 frames at the ends.
    return frames * bitrate * 1000 // (8 * PCM_RATE) + 4096


def mp3_header(audio):
    # Our FFmpeg output starts directly with MPEG-2 Layer III, 16 kHz, mono.
    return (len(audio) > 4 and audio[0] == 0xff and audio[1] & 0xfe == 0xf2
            and audio[2] & 0x0c == 0x08 and audio[3] & 0xc0 == 0xc0)


@dataclass(frozen=True)
class SpeechEndpoint:
    provider: str
    base_url: str
    model: str
    format: str
    bitrate: int
    chunk_seconds: int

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
        audio_format = (os.getenv('LV_STT_FORMAT') or 'auto').strip().lower()
        if audio_format == 'auto':
            # Keep WAV for arbitrary compatible APIs/models, whose codecs are unknown.
            compressed = provider == 'openrouter' and model in ('openai/whisper-large-v3', 'openai/whisper-large-v3-turbo')
            audio_format = 'mp3' if compressed else 'wav'
        if audio_format not in ('wav', 'mp3'):
            raise ValueError('LV_STT_FORMAT must be auto, mp3 or wav')
        bitrate = int(os.getenv('LV_STT_BITRATE_KBPS') or 64)
        if bitrate not in MP3_BITRATES:
            raise ValueError(f'LV_STT_BITRATE_KBPS must be one of {MP3_BITRATES}')
        seconds = int(os.getenv('LV_STT_CHUNK_SECONDS') or STT_CHUNK_SECONDS)
        if not 15 <= seconds <= MAX_CHUNK_SECONDS:
            raise ValueError(f'LV_STT_CHUNK_SECONDS must be between 15 and {MAX_CHUNK_SECONDS}')
        return cls(provider, base, model, audio_format, bitrate if audio_format == 'mp3' else 0, seconds)

    @property
    def destination(self):
        return hashlib.sha256(self.base_url.encode()).hexdigest()

    @property
    def identity(self):
        values = ['speech-v3', SPLIT_VERSION, self.provider, self.base_url, self.model,
                  PCM_RATE, self.chunk_seconds, self.format, self.bitrate]
        return hashlib.sha256(json.dumps(values).encode()).hexdigest()


def pcm_frames(stream):
    frames = stream.getnframes()
    if ((stream.getnchannels(), stream.getframerate(), stream.getsampwidth()) != (1, PCM_RATE, 2)
            or not 0 < frames <= MAX_VIDEO_SECONDS * PCM_RATE):
        raise ValueError('Invalid PCM format or duration')
    return frames


def pcm_fingerprint(stream):
    frames = pcm_frames(stream)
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


@dataclass(frozen=True)
class AudioChunk:
    start: int
    frames: int
    sha256: str
    silent: bool


def pcm_chunks(stream, seconds):
    """Partition by sample index, not rounded timestamps. Never skip quiet speech."""
    if not 0 < seconds <= MAX_CHUNK_SECONDS:
        raise ValueError('Invalid chunk size')
    frames = pcm_frames(stream)
    while stream.tell() < frames:
        start = stream.tell()
        count = min(PCM_RATE * seconds, frames - start)
        pcm = stream.readframes(count)
        if len(pcm) != count * 2:
            raise ValueError('Incomplete PCM data')
        if stream.tell() < frames:
            boundary = pause_boundary(pcm)
            stream.setpos(start + boundary)
            pcm = pcm[:boundary * 2]
        yield pcm


def chunk_plan(stream, seconds):
    """Verify the entire prepared track while retaining only a small manifest."""
    digest = hashlib.sha256()
    chunks = []
    for pcm in pcm_chunks(stream, seconds):
        digest.update(pcm)
        frames = len(pcm) // 2
        chunks.append(AudioChunk(stream.tell() - frames, frames, hashlib.sha256(pcm).hexdigest(),
                                 pcm.count(0) == len(pcm)))
    return digest.hexdigest(), chunks


def read_chunk(stream, start, frames, sha256):
    if start < 0 or not 0 < frames <= PCM_RATE * MAX_CHUNK_SECONDS or start + frames > pcm_frames(stream):
        raise ValueError('Invalid PCM range')
    stream.setpos(start)
    pcm = stream.readframes(frames)
    if len(pcm) != frames * 2 or hashlib.sha256(pcm).hexdigest() != sha256:
        raise ValueError('PCM chunk changed')
    return pcm


def wav_audio(pcm):
    output = io.BytesIO()
    with wave.open(output, 'wb') as part:
        part.setparams((1, 2, PCM_RATE, 0, 'NONE', 'not compressed'))
        part.writeframes(pcm)
    return output.getvalue()


def wav_chunks(stream):
    """Yield playable WAV chunks and progress. None marks a wholly silent PCM chunk."""
    for pcm in pcm_chunks(stream, STT_CHUNK_SECONDS):
        yield (None if pcm.count(0) == len(pcm) else wav_audio(pcm)), stream.tell() * 100 // stream.getnframes()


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

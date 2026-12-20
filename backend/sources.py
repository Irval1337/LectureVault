"""Job source formats. Only the server chooses sourceKind, from the uploaded parts."""

MAX_TEXT_CHARS = 1_000_000
MAX_TEXT_BYTES = MAX_TEXT_CHARS * 4
RECORDING_MIMES = ('video/', 'audio/')


def is_recording(job):
    # Jobs created before sourceKind always started with a video. Keep their
    # videoPath/temporaryVideo/deadline contract for both kinds of recording.
    return job.get('sourceKind', 'video') in ('video', 'audio')


def audio_mime(suffix, head):
    # Cheap container checks only. Decoding is confined to the media service.
    if suffix == '.mp3' and (head.startswith(b'ID3') or
                             (len(head) >= 4 and head[0] == 0xff and head[1] & 0xe6 == 0xe2)):
        return 'audio/mpeg'
    if suffix == '.wav' and head[:4] in (b'RIFF', b'RF64') and head[8:12] == b'WAVE':
        return 'audio/wav'
    if suffix == '.m4a' and head[4:8] == b'ftyp':
        return 'audio/mp4'
    if suffix == '.ogg' and head.startswith(b'OggS'):
        return 'audio/ogg'
    if suffix == '.flac' and head.startswith(b'fLaC'):
        return 'audio/flac'
    return None


def source_text(path):
    """Validate pasted and uploaded text without speech-specific cleanup."""
    with path.open('rb') as stream:
        raw = stream.read(MAX_TEXT_BYTES + 1)
    try:
        text = raw.decode('utf-8-sig')
    except UnicodeError:
        return None
    if len(raw) > MAX_TEXT_BYTES or len(text) > MAX_TEXT_CHARS or '\x00' in text or not text.strip():
        return None
    return text

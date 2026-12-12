import os
import re
import stat
import tempfile
from pathlib import PurePath
from urllib.parse import quote
from zipfile import ZIP_DEFLATED, ZipFile


from .markdown_assets import rewrite
from .media import MAX_TRANSCRIPT_BYTES
from .transcript import strip_subtitles

_UNSAFE_FILENAME = re.compile(r'[\x00-\x1f\x7f<>:"/\\|?*]')
_WINDOWS_DEVICE = re.compile(r'(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])', re.IGNORECASE)


def filename(value, default):
    clean = _UNSAFE_FILENAME.sub('_', value).strip(' .')
    if _WINDOWS_DEVICE.fullmatch(clean.partition('.')[0]):
        clean = '_' + clean
    if len(clean.encode()) > 230:
        extension = PurePath(clean).suffix
        if len(extension.encode()) > 10:
            extension = ''
        clean = clean.encode()[:230 - len(extension.encode())].decode(errors='ignore').rstrip(' .') + extension
    return clean or default


def localized_markdown(markdown, assets):
    def local_url(asset, page):
        if asset in assets:
            return quote(assets[asset], safe='/') + ('#page=' + page if page else '')
    return rewrite(markdown, local_url, export=True)


def open_asset_fd(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    if stat.S_ISREG(os.fstat(fd).st_mode):
        return fd
    os.close(fd)
    raise OSError('Expected a regular file')


def transcript_download_fd(fd):
    """Keep immutable cached transcripts intact when exporting older recordings."""
    with os.fdopen(fd, 'rb') as source:
        if os.fstat(fd).st_size <= MAX_TRANSCRIPT_BYTES:
            raw = source.read(MAX_TRANSCRIPT_BYTES + 1)
            text = raw.decode('utf-8', errors='surrogateescape')
            cleaned = strip_subtitles(text)
            if cleaned != text:
                with tempfile.TemporaryFile() as output:
                    output.write(cleaned.encode('utf-8', errors='surrogateescape'))
                    output.seek(0)
                    return os.dup(output.fileno())
            source.seek(0)
        return os.dup(fd)


class _ZipOutput:
    """Let ZipFile write records sequentially without buffering the entire archive."""
    def __init__(self):
        self.chunks = []

    def write(self, data):
        if data:
            self.chunks.append(data)
        return len(data)

    def flush(self):
        pass

    def drain(self):
        chunks, self.chunks = self.chunks, []
        return chunks


def stream_archive(title, markdown, entries):
    output = _ZipOutput()
    with ZipFile(output, mode='w') as archive:
        archive.writestr(title + '.md', markdown, compress_type=ZIP_DEFLATED)
        yield from output.drain()
        for name, path, transcript in entries:
            fd = open_asset_fd(path)
            if transcript:
                fd = transcript_download_fd(fd)
            with os.fdopen(fd, 'rb') as source, archive.open(name, 'w') as member:
                while chunk := source.read(256 * 1024):
                    member.write(chunk)
                    yield from output.drain()
            yield from output.drain()
    yield from output.drain()

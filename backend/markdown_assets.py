"""Find Markdown destinations without rewriting examples or changing source layout."""
import re

_ASSET = re.compile(
    r'(?P<prefix>!?\[(?:[^\[\]\\\n]|\\.)*\]\(\s*<?|^ {0,3}\[[^\]\n]+\]:\s*<?|<)'
    r'/api/assets/(?P<asset>[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})'
    r'(?:/slides/(?P<page>[1-9][0-9]{0,2})\.jpg)?(?=[\s)>?#]|$)', re.M)
_FENCE = re.compile(r'^ {0,3}(`{3,}|~{3,})')
_TICKS = re.compile(r'`+')


def _prose(markdown):
    """Yield source ranges outside fenced, indented and inline code."""
    fence = None
    start = offset = 0
    for line in markdown.splitlines(keepends=True):
        if fence:
            if re.fullmatch(r' {0,3}' + fence[0] + '{' + str(len(fence)) + r',}\s*', line):
                fence = None
        elif opening := _FENCE.match(line):
            fence = opening[1]
        elif not line.startswith(('    ', '\t')):
            offset += len(line)
            continue
        if start < offset:
            yield from _outside_spans(markdown, start, offset)
        offset += len(line)
        start = offset
    yield from _outside_spans(markdown, start, offset)


def _outside_spans(markdown, start, end):
    ticks = list(_TICKS.finditer(markdown, start, end))
    closing, by_size = {}, {}
    for tick in reversed(ticks):
        length = tick.end() - tick.start()
        closing[tick.start()] = by_size.get(length)
        by_size[length] = tick.end()
    for tick in ticks:
        right = closing[tick.start()]
        if tick.start() >= start and right:
            yield start, tick.start()
            start = right
    yield start, end


def references(markdown):
    if '/api/assets/' in markdown:
        for start, end in _prose(markdown):
            yield from _ASSET.finditer(markdown, start, end)


def rewrite(markdown, destination, *, export=False):
    chunks, offset = [], 0
    for match in references(markdown):
        url = destination(match['asset'], match['page'])
        if url is None:
            continue
        prefix = match['prefix']
        if export and match['page']:
            prefix = prefix.removeprefix('!')
        chunks.extend((markdown[offset:match.start()], prefix, url))
        offset = match.end()
    return ''.join(chunks) + markdown[offset:]

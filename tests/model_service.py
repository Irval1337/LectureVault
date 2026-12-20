"""Offline OpenAI-compatible service for the disposable browser test project."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import base64
import json
import time
from threading import Barrier, BrokenBarrierError

concurrent_requests = Barrier(2)
SPEECH_TEXT = 'Тестовая расшифровка получена через аудио API.'
speech_requests = []
SOURCE_CASES = {
    'Хеш-таблицы и разрешение коллизий': ('только PDF', True),
    'Структура каталога': ('текст пользователя', False),
    'Метод цепочек': ('текст пользователя', True),
    'Словари': ('аудиозаписи', False),
    'Открытая адресация': ('аудиозаписи', True),
}


class Handler(BaseHTTPRequestHandler):
    def send(self, data):
        body = json.dumps(data).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path != '/v1/models':
            return self.send_error(404)
        self.send({'data': [{'id': 'local-study:v2'}, {'id': 'local-small:v1'}]})

    def do_POST(self):
        if self.path == '/v1/audio/transcriptions':
            if self.headers.get('Authorization') != 'Bearer synthetic-speech-key':
                return self.send_error(401)
            body = json.loads(self.rfile.read(int(self.headers['content-length'])))
            if (body.get('model') != 'openai/whisper-large-v3-turbo' or body.get('language') != 'ru'
                    or body.get('input_audio', {}).get('format') != 'mp3'):
                return self.send_error(400)
            audio = base64.b64decode(body['input_audio']['data'], validate=True)
            # MPEG-2 Layer III, 64 kbps, 16 kHz, mono; a two-second synthetic tone.
            if not audio.startswith(b'\xff\xf3\x88\xc0') or not 16000 <= len(audio) <= 18000:
                return self.send_error(400)
            speech_requests.append(time.monotonic())
            if len(speech_requests) == 1:
                self.send_response(429)
                self.send_header('Retry-After', '6')
                self.end_headers()
                return
            if len(speech_requests) != 2 or speech_requests[1] - speech_requests[0] < 6:
                return self.send_error(400)
            return self.send({'text': SPEECH_TEXT, 'usage': {'seconds': 2}})
        if self.path != '/v1/chat/completions':
            return self.send_error(404)
        payload = json.loads(self.rfile.read(int(self.headers['content-length'])))
        source = json.loads(payload['messages'][1]['content'])
        instructions = payload['messages'][0]['content']
        if payload['model'] == 'local-study:v2' and source['title'] in SOURCE_CASES:
            expected, with_pdf = SOURCE_CASES[source['title']]
            if (expected not in instructions or bool(source['transcript']) != (expected != 'только PDF')
                    or bool(source['slides']) != with_pdf or (with_pdf and 'линейном пробировании' not in source['slides'])
                    or (expected == 'текст пользователя' and 'номер книги' not in source['transcript'])):
                return self.send_error(400)
            output = '## Поиск по ключу\n\nВ каталоге ключом служит номер книги.'
            if with_pdf:
                output += '\n\n## Коллизии\n\nПри линейном пробировании проверяют соседние ячейки по кругу.\n\n[[slide:3]]'
            return self.send({'choices': [{'message': {'content': output}, 'finish_reason': 'stop'}]})
        if 'до 750 слов' not in instructions or (source['slides'] and 'не более 5' not in instructions):
            return self.send_error(400)
        if payload['model'] == 'local-free:v1':
            if self.headers.get('Authorization') != 'Bearer synthetic-shared-key' or source['transcript'] != SPEECH_TEXT:
                return self.send_error(401)
            return self.send({'choices': [{'message': {'content': '## Бесплатная модель verified'}, 'finish_reason': 'stop'}]})
        if self.headers.get('Authorization') == 'Bearer synthetic-shared-key':
            return self.send_error(403)
        if not source['transcript'] or payload['model'] != 'local-study:v2':
            return self.send_error(400)
        if source['title'] == 'HTTPS STT':
            if source['transcript'] != SPEECH_TEXT:
                return self.send_error(400)
            return self.send({'choices': [{'message': {'content': '## Проверка\n\n' + SPEECH_TEXT}, 'finish_reason': 'stop'}]})
        if source['title'].startswith('Параллельная проверка'):
            try:
                concurrent_requests.wait(timeout=20)
            except BrokenBarrierError:
                return self.send_error(504)
            # Keep both generation slots occupied while the browser observes the next two transcripts.
            time.sleep(15)
        else:
            time.sleep(4)  # Let the regular generation stage appear in browser polling.
        self.send({'choices': [{'message': {'content': '## Результат\n\nРаспознана речь.\n\n[[slide:2]]'}, 'finish_reason': 'stop'}]})


ThreadingHTTPServer(('0.0.0.0', 8091), Handler).serve_forever()

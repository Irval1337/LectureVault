import re
import threading

from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse

from .sources import MAX_TEXT_BYTES

MIB = 1024 * 1024
TRANSCRIPTION_DENIED = 'Распознавание речи недоступно для этого аккаунта. Используйте текст или PDF.'
BODY_TOO_LARGE = 'Запрос превышает допустимый размер.'


class RequestBodyLimits:
    """Bound bytes as they arrive, including the multipart parser's temporary files."""

    def __init__(self, app, settings):
        self.app = app
        self.settings = settings
        self.reserved = 0
        self.lock = threading.Lock()

    async def __call__(self, scope, receive, send):
        if scope['type'] != 'http' or scope['method'] not in ('POST', 'PUT', 'PATCH', 'DELETE'):
            return await self.app(scope, receive, send)

        request = Request(scope)
        path = request.url.path
        multipart = request.headers.get('content-type', '').lower().startswith('multipart/form-data')
        # A maximum-size video plus slides fits the deployed 650 MiB API tmpfs.
        budget = self.settings.max_video + self.settings.max_pdf + 3 * MIB
        denial = HTTPException(413, BODY_TOO_LARGE)
        limit = 6 * MIB
        if multipart and (path == '/api/jobs' or re.fullmatch(r'/api/jobs/[^/]+/retry', path)):
            limit = budget if path == '/api/jobs' else self.settings.max_video + MIB
            session = request.scope.get('state', {}).get('session', {})
            if self.settings.environment != 'test' and not self.settings.transcription_allowed(session.get('email', '')):
                # A user without STT access can still submit one PDF and UTF-8 text.
                # The endpoint separately checks recording parts before storing them.
                limit = 64 * 1024 + (self.settings.max_pdf + MAX_TEXT_BYTES if path == '/api/jobs' else 0)
                denial = HTTPException(403, TRANSCRIPTION_DENIED)
        elif multipart and re.fullmatch(r'/api/notes/[^/]+/assets', path):
            limit = self.settings.max_image + MIB

        try:
            length = int(request.headers.get('content-length', limit))
            if length < 0:
                raise ValueError
        except ValueError:
            return await JSONResponse({'detail': 'Неверный размер запроса.'}, status_code=400)(scope, receive, send)
        if length > limit:
            return await JSONResponse({'detail': denial.detail}, status_code=denial.status_code)(scope, receive, send)

        reservation = length if multipart else 0
        with self.lock:
            available = reservation <= budget - self.reserved
            if available:
                self.reserved += reservation
        if not available:
            return await JSONResponse({'detail': 'Дождитесь завершения текущей загрузки и повторите попытку.'},
                                      status_code=429, headers={'Retry-After': '5'})(scope, receive, send)

        received = 0

        async def limited_receive():
            nonlocal received
            message = await receive()
            received += len(message.get('body', b''))
            if received > length:
                raise denial
            return message

        try:
            await self.app(scope, limited_receive, send)
        finally:
            with self.lock:
                self.reserved -= reservation

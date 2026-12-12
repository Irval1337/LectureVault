"""One administrator-selected Chat Completions model, independent of user profiles."""
import hashlib
import os
import time
from urllib.parse import urlsplit

from fastapi import HTTPException

from backend.providers import ANTHROPIC_BASE, OPENAI_BASE, SHARED_CHANGED, SHARED_UNAVAILABLE, valid_api_key, valid_model
from . import compatible
from .common import fail

SERVICES = {
    'openai': ('OpenAI', OPENAI_BASE),
    'openrouter': ('OpenRouter', 'https://openrouter.ai/api/v1'),
    'claude': ('Anthropic', ANTHROPIC_BASE),
    'anthropic': ('Anthropic', ANTHROPIC_BASE),
}
QUOTA_MESSAGE = 'Провайдер бесплатной модели сообщил о лимите. Попробуйте позже или подключите свой аккаунт в настройках.'
# A short pause after a provider rejection avoids sending more lectures while the account is out of credit.
quota_pause = None


def setting(name):
    return os.getenv('LV_SHARED_LLM_' + name, '').strip()


def limit(value):
    return int(value) if value.isascii() and value.isdigit() and len(value) <= 9 else 0


def configuration():
    provider = setting('PROVIDER').lower()
    if not provider:
        return None, None
    item = {'id': 'shared', 'name': 'Бесплатная модель', 'connected': False, 'models': [], 'message': SHARED_UNAVAILABLE}
    name, base = SERVICES.get(provider, ('', ''))
    if provider == 'compatible':
        try:
            base = compatible.normalize(setting('BASE_URL'))
        except HTTPException:
            return item, None
        name = urlsplit(base).hostname
    elif setting('BASE_URL') or not base:
        return item, None
    key, model = setting('API_KEY'), setting('MODEL')
    images = setting('IMAGES').lower() or '0'
    if (not key or not valid_api_key('openai', key) or not valid_model(model)
            or images not in ('0', '1', 'true', 'false')):
        return item, None
    total = limit(setting('DAILY_LIMIT'))
    personal = limit(setting('USER_DAILY_LIMIT') or str(total))
    if not total or not personal:
        item['message'] = 'Бесплатные генерации отключены. Подключите свой аккаунт в настройках.'
        return item, None
    vision = images in ('1', 'true')
    # Rotate the key without invalidating jobs. Never redirect queued material to another endpoint or model.
    target = hashlib.sha256(f'{base}\n{model}\n{vision}'.encode()).hexdigest()
    item.update(service=name, sharedTarget=target, dailyLimit=total, userDailyLimit=personal,
                models=[{'id': model, 'name': model, 'efforts': [], 'supportsImages': vision}])
    if quota_pause and quota_pause[0] == target and time.monotonic() < quota_pause[1]:
        item.update(code='SHARED_LIMIT', message=QUOTA_MESSAGE)
    else:
        item.update(connected=True)
        del item['message']
    return item, {'baseUrl': base, 'key': key, 'sharedTarget': target}


def catalog():
    item, _ = configuration()
    return [item] if item else []


def context(body):
    item, config = configuration()
    if not config:
        fail('SHARED_UNAVAILABLE', SHARED_UNAVAILABLE)
    if not item['connected']:
        fail('SHARED_LIMIT', QUOTA_MESSAGE)
    option = item['models'][0]
    if (body.sharedTarget != item['sharedTarget'] or body.apiBase is not None
            or body.model != option['id'] or body.effort != 'medium'):
        fail('API_CHANGED', SHARED_CHANGED)
    return config, option


def generate(config, model, system, prompt, **options):
    global quota_pause
    try:
        return compatible.generate(config, model, system, prompt, **options)
    except HTTPException as error:
        code = error.detail.get('code') if isinstance(error.detail, dict) else None
        if code == 'API_QUOTA':
            quota_pause = (config['sharedTarget'], time.monotonic() + 300)
            fail('SHARED_LIMIT', QUOTA_MESSAGE)
        if code in ('API_RESPONSE', 'API_URL', 'API_UNAVAILABLE', 'API_TIMEOUT'):
            fail('SHARED_UNAVAILABLE', SHARED_UNAVAILABLE)
        raise

"""Public availability and atomic daily reservations for the shared generation account."""
from fastapi import HTTPException

from .auth import consume_limit, limit_window
from .db import now
from .providers import SHARED_CHANGED, SHARED_UNAVAILABLE

DAY = 86400
EXHAUSTED = 'Бесплатный лимит на сегодня исчерпан. Выберите своё подключение или добавьте его в настройках.'


def unavailable(item):
    code = item.get('code', 'SHARED_UNAVAILABLE')
    raise HTTPException(429 if code == 'SHARED_LIMIT' else 422,
                        {'field': 'provider', 'code': code, 'message': item.get('message', SHARED_UNAVAILABLE)})


def availability(db, user_id, item, *, reserve=False):
    if not item.get('connected'):
        if reserve:
            unavailable(item)
        return item
    stamp = now()
    limits = [('shared:all', item['dailyLimit']), ('shared:user:' + user_id, item['userDailyLimit'])]
    remaining = []
    for key, maximum in limits:
        _, _, reset, used = limit_window(db, key, DAY, stamp)
        remaining.append(maximum - used)
    public = {**item, 'remaining': max(0, min(remaining)), 'resetAt': reset}
    if not public['remaining']:
        public.update(connected=False, code='SHARED_LIMIT', message=EXHAUSTED)
    if reserve:
        # The caller holds BEGIN IMMEDIATE. Both counters and the new attempt commit together.
        if not public['connected']:
            unavailable(public)
        for key, maximum in limits:
            consume_limit(db, key, maximum, DAY, stamp=stamp)
    return public


def check(settings, user_id, *, target=None, model=None):
    from .worker import JobError, rpc
    try:
        status = rpc(settings, settings.provider_url(user_id), '/providers/status',
                     {'userId': user_id, 'sharedOnly': True}, timeout=10)
    except JobError:
        unavailable({})
    item = next((p for p in status['providers'] if p['id'] == 'shared'), {})
    if not item.get('connected'):
        unavailable(item)
    if ((target is not None and target != item.get('sharedTarget'))
            or (model is not None and (not target or model != item['models'][0]['id']))):
        raise HTTPException(409, {'field': 'provider', 'code': 'API_CHANGED', 'message': SHARED_CHANGED})
    return item

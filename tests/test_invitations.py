"""Invitation lifetimes, atomic activation limits and owner-controlled membership."""
import hashlib
from concurrent.futures import ThreadPoolExecutor

from fastapi.testclient import TestClient

from backend.db import connect, initialize, now
from tests.test_api import HEADERS, course, env, login, register, share


def test_reusable_invite_only_charges_new_access_and_survives_reload(env):
    client, settings, owner, reader = env
    cid = course(client)
    path = f'/api/courses/{cid}'
    invite = path + '/invite'
    link = client.post(invite, json={'ttlHours': None, 'maxUses': 2}).raise_for_status().json()
    assert link['expires'] is None and link['uses'] == 0
    assert client.get(invite).json() == link
    with connect(settings) as db:
        row = db.execute('SELECT * FROM course_invites').fetchone()
        assert row['digest'] == hashlib.sha256(link['token'].encode()).hexdigest()
        assert link['token'].encode() not in row['encrypted_token']
    assert client.post('/api/invitations/accept', json=link).json()['role'] == 'owner'
    login(client, 'reader')
    assert client.post('/api/invitations/preview', json=link).json()['currentRole'] is None
    assert client.get('/api/state').json()['courses'] == []
    for _ in range(2):
        assert client.post('/api/invitations/accept', json=link).json()['role'] == 'viewer'
    assert client.get(invite).status_code == 403
    assert client.patch(invite, json={'token': link['token'], 'ttlHours': 1}).status_code == 403
    assert client.delete(invite).status_code == 403
    members = client.get(path + '/members').json()
    assert {m['id']: m['email'] for m in members} == {owner['id']: None, reader['id']: reader['email']}
    login(client)
    assert client.get(invite).json()['uses'] == 1
    assert client.patch(invite, json={'token': link['token'], 'maxUses': 1}).status_code == 422
    changed = client.patch(invite, json={'token': link['token'], 'ttlHours': 1}).raise_for_status().json()
    assert changed['uses'] == 1 and changed['maxUses'] == 2 and changed['token'] == link['token']
    assert 3590000 < changed['expires'] - now() <= 3600000
    register(client, 'student')
    assert client.post('/api/invitations/accept', json=link).json()['id'] == cid
    assert client.post('/api/invitations/preview', json=link).status_code == 404
    login(client)
    assert not client.get(invite).json()['active']
    login(client, 'reader')
    assert client.get('/api/state').json()['courses'][0]['role'] == 'viewer'


def test_unlimited_link_does_not_override_an_owners_demotion_or_removal(env):
    client, _, _, reader = env
    cid = course(client)
    share(client, cid, 'viewer')
    path = f'/api/courses/{cid}'
    invite = path + '/invite'
    member = path + '/members/' + reader['id']
    link = client.post(invite, json={'role': 'editor', 'maxUses': None, 'ttlHours': None}).json()
    login(client, 'reader')
    assert client.post('/api/invitations/accept', json=link).json()['role'] == 'editor'
    login(client)
    status = client.get(invite).json()
    assert status['uses'] == 1 and status['maxUses'] is None
    for role in ['viewer', 'none']:
        client.put(member, json={'role': role}).raise_for_status()
        login(client, 'reader')
        assert client.post('/api/invitations/accept', json=link).status_code == 404
        assert client.post('/api/notes', json={'courseId': cid}).status_code == (403 if role == 'viewer' else 404)
        login(client)
    register(client, 'student')
    assert client.post('/api/invitations/accept', json=link).json()['role'] == 'editor'
    login(client)
    assert client.get(invite).json()['uses'] == 2
    new_link = client.post(invite, json={'role': 'viewer', 'ttlHours': None}).json()
    assert client.patch(invite, json={'token': link['token'], 'maxUses': 5}).status_code == 409
    login(client, 'reader')
    assert client.post('/api/invitations/accept', json=link).status_code == 404
    assert client.post('/api/invitations/accept', json=new_link).json()['role'] == 'viewer'


def test_concurrent_last_activation_is_atomic(env):
    client, _, _, _ = env
    cid = course(client)
    link = client.post(f'/api/courses/{cid}/invite', json={'maxUses': 1, 'ttlHours': None}).json()
    login(client, 'reader')
    with TestClient(client.app, headers=HEADERS) as other:
        register(other, 'student')
        with ThreadPoolExecutor(max_workers=2) as pool:
            statuses = list(pool.map(lambda c: c.post('/api/invitations/accept', json=link).status_code, [client, other]))
        assert sorted(statuses) == [200, 404]
        assert sorted(len(c.get('/api/state').json()['courses']) for c in [client, other]) == [0, 1]


def test_invite_validation_expiry_revocation_and_moving_into_open_category(env):
    client, settings, _, _ = env
    cid = course(client)
    invite = f'/api/courses/{cid}/invite'
    for invalid in ({'ttlHours': 0}, {'ttlHours': -1}, {'ttlHours': True}, {'maxUses': 0},
                    {'maxUses': 101}, {'maxUses': False}, {'maxUses': 1.5}, {'role': 'owner'}):
        assert client.post(invite, json=invalid).status_code == 422
    link = client.post(invite, json={'ttlHours': None, 'maxUses': 10}).json()
    other = course(client, title='Собственные материалы')
    move = f'/api/courses/{other}/location'
    confirm = client.put(move, json={'courseId': cid})
    assert confirm.status_code == 409 and '10' in confirm.json()['detail']['message']
    client.patch(invite, json={'token': link['token'], 'maxUses': None}).raise_for_status()
    stale = client.put(move, json={'courseId': cid, 'confirmation': confirm.json()['detail']['confirmation']})
    assert stale.status_code == 409 and 'без лимита' in stale.json()['detail']['message']
    client.delete(invite).raise_for_status()
    assert client.post('/api/invitations/preview', json=link).status_code == 404
    link = client.post(invite, json={'maxUses': None}).json()
    assert 86390000 < link['expires'] - now() <= 86400000
    login(client, 'reader')
    client.post('/api/invitations/accept', json=link).raise_for_status()
    with connect(settings) as db:
        db.execute('UPDATE course_invites SET expires=0')
    assert client.post('/api/invitations/accept', json=link).status_code == 404
    assert client.get('/api/state').json()['courses'][0]['id'] == cid
    login(client)
    assert client.patch(invite, json={'token': link['token'], 'ttlHours': None}).status_code == 409


def test_old_invite_still_expires_and_can_only_be_used_once(env):
    client, settings, _, _ = env
    cid = course(client)
    token = 'a' * 43
    expires = now() + 60000
    with connect(settings) as db:
        db.execute('DROP TABLE invite_exclusions')
        db.execute('DROP TABLE course_invites')
        db.execute('''CREATE TABLE course_invites (
            course_id TEXT PRIMARY KEY REFERENCES courses(id) ON DELETE CASCADE,
            digest TEXT NOT NULL UNIQUE, role TEXT NOT NULL, expires INTEGER NOT NULL)''')
        db.execute('INSERT INTO course_invites VALUES (?,?,?,?)',
                   (cid, hashlib.sha256(token.encode()).hexdigest(), 'viewer', expires))
    initialize(settings)
    initialize(settings)
    result = client.get(f'/api/courses/{cid}/invite').json()
    assert result['active'] and not result['token'] and result['expires'] == expires and result['maxUses'] == 1
    login(client, 'reader')
    assert client.post('/api/invitations/accept', json={'token': token}).json()['id'] == cid
    assert client.post('/api/invitations/accept', json={'token': token}).status_code == 404

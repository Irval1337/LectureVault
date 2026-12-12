"""Commit generated notes or keep a short-lived result when space runs out."""
from .db import job_json, now, uid
from .note_quota import NoteUsage

RESULT_TTL_MS = 24 * 60 * 60 * 1000


def save_generated_note(db, job_id, markdown, model=None):
    """Caller holds a write transaction and has checked the sender's current access."""
    job = job_json(db.execute('SELECT * FROM jobs WHERE id=?', (job_id,)).fetchone())
    if model and model != job.get('model'):
        db.execute("UPDATE jobs SET payload=json_set(payload,'$.model',?) WHERE id=?", (model, job_id))
    timestamp = now()
    existing = db.execute('SELECT id FROM notes WHERE job_id=?', (job_id,)).fetchone()
    if existing:
        note_id = existing['id']
    elif NoteUsage.read(db, job['courseId']).reserve(markdown):
        note_id = uid()
        db.execute("""INSERT INTO notes(id,course_id,title,markdown,origin,created_at,updated_at,job_id,is_mock,created_by)
            VALUES (?,?,?,?,'generated',?,?,?,?,?)""",
            (note_id, job['courseId'], job['title'], markdown, timestamp, timestamp,
             job_id, int(job['mode'] == 'mock'), job['createdBy']))
        if job.get('category'):
            db.execute('INSERT INTO note_categories VALUES (?,?)', (note_id, job['category']))
    else:
        if job['status'] != 'failed':
            db.execute('INSERT INTO pending_results(job_id,sender_id,markdown,expires) VALUES (?,?,?,?)',
                       (job_id, job['createdBy'], markdown, timestamp + RESULT_TTL_MS))
            db.execute("""UPDATE jobs SET status='failed',completed_at=?,error_code='NOTE_QUOTA_RESULT',
                error=?,payload=json_set(payload,'$.failedStage',status) WHERE id=?""",
                (timestamp, 'Места для заметки не хватило. Отправитель может скачать или сохранить результат в течение 24 часов.', job_id))
        return None
    db.execute('DELETE FROM pending_results WHERE job_id=?', (job_id,))
    db.execute("""UPDATE jobs SET status='ready',completed_at=?,note_id=?,error=NULL,error_code=NULL,
        payload=json_remove(payload,'$.failedStage') WHERE id=?""", (timestamp, note_id, job_id))
    return note_id


def discard_expired_results(db):
    db.execute('DELETE FROM pending_results WHERE expires<=?', (now(),))

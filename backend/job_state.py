"""Job state checks shared by the worker entry point and media processing."""


class JobError(Exception):
    def __init__(self, code, message, *, details=None):
        self.code, self.message = code, message
        # Private runner metadata (e.g. retry policy and timings), never exposed by fail_job.
        self.details = details or {}
        super().__init__(message)


class JobStopped(Exception):
    pass


def check_active(db, job_id):
    row = db.execute("""SELECT j.status,j.error_code,
        (owner.disabled=0 AND sender.disabled=0 AND
         (j.created_by=c.owner_id OR (c.workspace='shared' AND m.role='editor'))) AS writable
        FROM jobs j JOIN courses c ON c.id=j.course_id
        LEFT JOIN users owner ON owner.id=c.owner_id LEFT JOIN users sender ON sender.id=j.created_by
        LEFT JOIN members m ON m.course_id=c.id AND m.user_id=j.created_by
        WHERE j.id=?""", (job_id,)).fetchone()
    if not row or row['status'] in ('ready', 'failed', 'cancelled'):
        raise JobStopped()
    if row['error_code'] == 'ACCESS_REVOKED' or not row['writable']:
        raise JobError('ACCESS_REVOKED', 'Права на запись в категорию отозваны.')

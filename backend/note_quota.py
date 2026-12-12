"""One quota calculation for writes, batch imports and the queue worker."""
from dataclasses import dataclass

MAX_NOTES = 5000
MAX_BYTES = 25 * 1024**2


@dataclass
class NoteUsage:
    count: int
    size: int

    @classmethod
    def read(cls, db, course_id, replacing=None):
        row = db.execute("""SELECT count(*),coalesce(sum(length(CAST(n.markdown AS BLOB))),0)
            FROM notes n JOIN courses c ON c.id=n.course_id
            WHERE c.owner_id=(SELECT owner_id FROM courses WHERE id=?) AND n.id!=?""",
            (course_id, replacing or '')).fetchone()
        return cls(*row)

    def reserve(self, markdown):
        # The final generated document must be nonempty, even before its size is known.
        size = len(markdown.encode()) if markdown is not None else 1
        if self.count >= MAX_NOTES or self.size + size > MAX_BYTES:
            return False
        self.count += 1
        self.size += size
        return True

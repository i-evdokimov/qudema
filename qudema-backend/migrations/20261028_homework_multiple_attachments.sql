BEGIN;

CREATE TABLE IF NOT EXISTS homework_attachments (
    id BIGSERIAL PRIMARY KEY,
    homework_id INTEGER NOT NULL REFERENCES homeworks(id) ON DELETE CASCADE,
    file_url TEXT NOT NULL,
    original_name TEXT NOT NULL,
    mime_type TEXT,
    size_bytes BIGINT NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS homework_attachments_file_uq
    ON homework_attachments(homework_id, file_url);
CREATE INDEX IF NOT EXISTS homework_attachments_homework_idx
    ON homework_attachments(homework_id);

CREATE TABLE IF NOT EXISTS submission_attachments (
    id BIGSERIAL PRIMARY KEY,
    homework_id INTEGER NOT NULL,
    student_id INTEGER NOT NULL,
    file_url TEXT NOT NULL,
    original_name TEXT NOT NULL,
    mime_type TEXT,
    size_bytes BIGINT NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT submission_attachments_submission_fk
        FOREIGN KEY (homework_id, student_id)
        REFERENCES submissions(homework_id, student_id)
        ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS submission_attachments_file_uq
    ON submission_attachments(homework_id, student_id, file_url);
CREATE INDEX IF NOT EXISTS submission_attachments_submission_idx
    ON submission_attachments(homework_id, student_id);

-- Preserve existing homework files in the new attachment table.
INSERT INTO homework_attachments
    (homework_id, file_url, original_name, mime_type, size_bytes)
SELECT
    h.id,
    h.file_url,
    LEFT(regexp_replace(h.file_url, '^.*/', ''), 255),
    NULL,
    0
FROM homeworks h
WHERE h.file_url IS NOT NULL
  AND BTRIM(h.file_url) <> ''
ON CONFLICT (homework_id, file_url) DO NOTHING;

-- Preserve existing student submission files in the new attachment table.
INSERT INTO submission_attachments
    (homework_id, student_id, file_url, original_name, mime_type, size_bytes)
SELECT
    s.homework_id,
    s.student_id,
    s.submission_file_url,
    LEFT(regexp_replace(s.submission_file_url, '^.*/', ''), 255),
    NULL,
    0
FROM submissions s
WHERE s.homework_id IS NOT NULL
  AND s.student_id IS NOT NULL
  AND s.submission_file_url IS NOT NULL
  AND BTRIM(s.submission_file_url) <> ''
ON CONFLICT (homework_id, student_id, file_url) DO NOTHING;

COMMIT;

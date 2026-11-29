-- Notices that the published text a rule pack quotes changed (docs/design/published-text-changes.md). The facts are
-- observations and need no table. The notice is a new kind, sent to the people who may adopt packs, and a person may
-- turn its email off like the others.

-- The check on a notice's kind is restated as migration 0090 left it, with that one kind added.
ALTER TABLE notices DROP CONSTRAINT notices_kind_check;
ALTER TABLE notices ADD CONSTRAINT notices_kind_check
 CHECK(kind IN ('assigned','due','overdue','acknowledgement','digest','published_text'));

ALTER TABLE notice_settings ADD COLUMN published_text boolean NOT NULL DEFAULT true;

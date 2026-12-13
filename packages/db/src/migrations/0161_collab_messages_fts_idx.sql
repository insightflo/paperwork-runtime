CREATE INDEX IF NOT EXISTS "idx_collab_messages_fts"
  ON "collab_messages" USING GIN (to_tsvector('simple', coalesce("body", '')));

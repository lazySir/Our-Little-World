-- A completed wish can be converted into at most one memory per space.
-- Keep the link in Entry.data so existing v1 ZIP snapshots remain schema-compatible.
CREATE UNIQUE INDEX "Entry_memory_source_wish_key"
ON "Entry" ("spaceId", json_extract("data", '$.sourceWishId'))
WHERE "kind" = 'memories'
  AND json_type("data", '$.sourceWishId') = 'text';

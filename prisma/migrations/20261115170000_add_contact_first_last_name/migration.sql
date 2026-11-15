ALTER TABLE "contact"
    ADD COLUMN "firstName" TEXT,
    ADD COLUMN "lastName" TEXT;

UPDATE "contact"
SET
    "firstName" = NULLIF(split_part(btrim("name"), ' ', 1), ''),
    "lastName" = CASE
        WHEN position(' ' IN btrim("name")) > 0
        THEN NULLIF(btrim(substr(btrim("name"), position(' ' IN btrim("name")) + 1)), '')
        ELSE NULL
    END
WHERE "name" IS NOT NULL AND btrim("name") <> '';

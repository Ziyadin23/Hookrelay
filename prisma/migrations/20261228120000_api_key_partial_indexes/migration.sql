-- The unique indexes on the two key hashes become partial ones: still unique and
-- still used by the lookups, but no longer something a foreign key could point at.
--
-- Why that matters (#178): Postgres takes a change of a column with a plain unique
-- index for a change of the row's key, and takes the strongest row lock for it.
-- That lock waits for every event being inserted (they hold FOR KEY SHARE on the
-- application's row), so a key rotation waited for as long as events kept coming.
-- With a partial index it is an ordinary update, which goes together with them.
--
-- schema.prisma keeps a plain `@unique` on both columns: Prisma does not look at
-- the WHERE.
DROP INDEX "applications_api_key_hash_key";
CREATE UNIQUE INDEX "applications_api_key_hash_key" ON "applications"("api_key_hash") WHERE "api_key_hash" IS NOT NULL;

DROP INDEX "applications_previous_api_key_hash_key";
CREATE UNIQUE INDEX "applications_previous_api_key_hash_key" ON "applications"("previous_api_key_hash") WHERE "previous_api_key_hash" IS NOT NULL;

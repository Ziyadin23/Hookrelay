-- Prisma creates scalar-list columns without a default, so a row inserted
-- without event_types got NULL, which neither "is empty" (= all types) nor
-- contains any type: such an endpoint silently received nothing.
UPDATE "endpoints" SET "event_types" = ARRAY[]::TEXT[] WHERE "event_types" IS NULL;

-- AlterTable
ALTER TABLE "endpoints" ALTER COLUMN "event_types" SET DEFAULT ARRAY[]::TEXT[];

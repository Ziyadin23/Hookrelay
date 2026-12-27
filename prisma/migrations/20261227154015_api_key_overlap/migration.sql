-- AlterTable
ALTER TABLE "applications" ADD COLUMN     "previous_api_key_hash" TEXT,
ADD COLUMN     "previous_key_expires_at" TIMESTAMP(3);

-- CreateIndex
CREATE UNIQUE INDEX "applications_previous_api_key_hash_key" ON "applications"("previous_api_key_hash");

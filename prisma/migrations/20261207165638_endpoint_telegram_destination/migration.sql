-- CreateEnum
CREATE TYPE "EndpointType" AS ENUM ('HTTP', 'TELEGRAM');

-- AlterTable
ALTER TABLE "endpoints" ADD COLUMN     "telegram_bot_token" TEXT,
ADD COLUMN     "telegram_chat_id" TEXT,
ADD COLUMN     "type" "EndpointType" NOT NULL DEFAULT 'HTTP',
ALTER COLUMN "url" DROP NOT NULL;

CREATE TYPE "VerificationMode" AS ENUM ('OFF', 'WARN', 'ENFORCE');

ALTER TABLE "mail_hub_settings"
ADD COLUMN "verificationMode" "VerificationMode" NOT NULL DEFAULT 'WARN';

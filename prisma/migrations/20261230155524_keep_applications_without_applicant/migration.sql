-- DropForeignKey
ALTER TABLE "OrganizationRequest" DROP CONSTRAINT "OrganizationRequest_userId_fkey";

-- AlterTable
ALTER TABLE "OrganizationRequest" ALTER COLUMN "userId" DROP NOT NULL;

-- AddForeignKey
ALTER TABLE "OrganizationRequest" ADD CONSTRAINT "OrganizationRequest_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

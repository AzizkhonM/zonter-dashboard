import { S3Client } from "@aws-sdk/client-s3";
import { MANUAL_TEST_MODE } from "@/lib/manual-test-mode";

async function refuse(): Promise<never> {
  throw new Error("MANUAL_TEST_STORAGE_DISABLED");
}

function createClient() {
  return new S3Client({
    region: "auto",
    endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: process.env.R2_ACCESS_KEY_ID!,
      secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
    },
  });
}

// Uploads and deletes are the only operations the app uses.
export const r2: Pick<S3Client, "send"> = MANUAL_TEST_MODE
  ? { send: refuse }
  : createClient();

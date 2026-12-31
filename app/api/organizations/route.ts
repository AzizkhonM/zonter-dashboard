import { NextResponse } from "next/server";
import { DeleteObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { prisma } from "@/lib/prisma";
import { Prisma } from "@prisma/client";
import { verifyToken } from "@/lib/jwt";
import { logError } from "@/lib/safe-log";
import { r2 } from "@/lib/r2";
import {
  hasImageSignature,
  IMAGE_TYPES,
  type ImageType,
} from "@/lib/image-signature";
import { notifyTelegram } from "@/lib/telegram";
import { cookies } from "next/headers";
import { OrganizationType, Locale } from "@prisma/client";

const MAX_LOGO_SIZE = 5 * 1024 * 1024; // 5 MB

function isOrganizationType(value: string): value is OrganizationType {
  return Object.values(OrganizationType).includes(value as OrganizationType);
}

function isImageType(value: string): value is ImageType {
  return IMAGE_TYPES.includes(value as ImageType);
}

function isLocale(value: string): value is Locale {
  return Object.values(Locale).includes(value as Locale);
}

export async function POST(req: Request) {
  let uploadedLogoKey: string | null = null;

  try {
    // 1. Auth
    const cookieStore = await cookies();
    const token = cookieStore.get("token")?.value?.trim();

    if (!token) {
      return NextResponse.json({ error: "UNAUTHORIZED" }, { status: 401 });
    }

    let decoded;

    try {
      decoded = await verifyToken(token);
    } catch {
      return NextResponse.json({ error: "INVALID_TOKEN" }, { status: 401 });
    }

    if (!decoded?.userId) {
      return NextResponse.json({ error: "INVALID_TOKEN" }, { status: 401 });
    }

    const userId = decoded.userId;

    // The cookie can be older than the account's last change.
    const user = await prisma.user.findUnique({
      where: {
        id: userId,
      },
      select: {
        isActive: true,
      },
    });

    if (!user) {
      return NextResponse.json({ error: "USER_NOT_FOUND" }, { status: 404 });
    }

    if (!user.isActive) {
      return NextResponse.json({ error: "FORBIDDEN" }, { status: 403 });
    }

    // 2. Only one pending request
    const pendingRequest = await prisma.organizationRequest.findFirst({
      where: {
        userId,
        status: "PENDING",
      },
      select: {
        id: true,
      },
    });

    if (pendingRequest) {
      return NextResponse.json(
        { error: "PENDING_REQUEST_EXISTS" },
        { status: 409 },
      );
    }

    // 3. FormData
    let formData: FormData;

    try {
      formData = await req.formData();
    } catch {
      return NextResponse.json(
        { error: "INVALID_REQUEST_BODY" },
        { status: 400 },
      );
    }

    const name = String(formData.get("name") ?? "").trim();

    const type = String(formData.get("type") ?? "").trim();

    const locale = String(formData.get("locale") ?? "").trim();

    const description = String(formData.get("description") ?? "").trim();

    const affiliatedOrganization = String(
      formData.get("affiliatedOrganization") ?? "",
    ).trim();

    const website = String(formData.get("website") ?? "").trim();

    const country = String(formData.get("country") ?? "").trim();

    const region = String(formData.get("region") ?? "").trim();

    const city = String(formData.get("city") ?? "").trim();

    const reason = String(formData.get("reason") ?? "").trim();

    const logo = formData.get("logo");

    // 4. Validation
    if (!name || name.length < 3) {
      return NextResponse.json({ error: "INVALID_NAME" }, { status: 400 });
    }

    if (!isOrganizationType(type)) {
      return NextResponse.json({ error: "INVALID_TYPE" }, { status: 400 });
    }

    if (!isLocale(locale)) {
      return NextResponse.json({ error: "INVALID_LOCALE" }, { status: 400 });
    }

    if (!country) {
      return NextResponse.json({ error: "INVALID_COUNTRY" }, { status: 400 });
    }

    // 5. Logo upload
    let logoUrl: string | null = null;

    if (logo instanceof File && logo.size > 0) {
      const contentType = logo.type;

      if (!isImageType(contentType)) {
        return NextResponse.json(
          { error: "INVALID_LOGO_TYPE" },
          { status: 400 },
        );
      }

      if (logo.size > MAX_LOGO_SIZE) {
        return NextResponse.json({ error: "LOGO_TOO_LARGE" }, { status: 400 });
      }

      const buffer = Buffer.from(await logo.arrayBuffer());

      // The type above is only what the sender says.
      if (!hasImageSignature(buffer, contentType)) {
        return NextResponse.json(
          { error: "INVALID_LOGO_TYPE" },
          { status: 400 },
        );
      }

      const extension =
        contentType === "image/png"
          ? "png"
          : contentType === "image/webp"
            ? "webp"
            : "jpg";

      const fileName = `${crypto.randomUUID()}.${extension}`;
      const key = `organization-logo/${fileName}`;

      await r2.send(
        new PutObjectCommand({
          Bucket: process.env.R2_BUCKET_NAME!,
          Key: key,
          Body: buffer,
          ContentType: contentType,
        }),
      );

      uploadedLogoKey = key;
      logoUrl = key;
    }

    // 6. Create request
    const request = await prisma.organizationRequest.create({
      data: {
        userId,

        name,
        description: description || null,
        logoUrl,

        type,
        locale,

        affiliatedOrganization: affiliatedOrganization || null,

        website: website || null,
        country,
        region: region || null,
        city: city || null,
        reason: reason || null,
      },
    });

    notifyTelegram("ORGANIZATION_APPLICATION");

    return NextResponse.json(
      {
        success: true,
        requestId: request.id,
      },
      { status: 201 },
    );
  } catch (error) {
    logError("CREATE_ORGANIZATION_ERROR", error);

    // Without an application nothing refers to the uploaded logo.
    if (uploadedLogoKey) {
      try {
        await r2.send(
          new DeleteObjectCommand({
            Bucket: process.env.R2_BUCKET_NAME!,
            Key: uploadedLogoKey,
          }),
        );
      } catch (cleanupError) {
        logError("R2_CLEANUP_ERROR", cleanupError);
      }
    }

    // DB unique constraint:
    // one PENDING request per user
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      return NextResponse.json(
        { error: "PENDING_REQUEST_EXISTS" },
        { status: 409 },
      );
    }

    // DB foreign key: the account was deleted after it was checked
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2003"
    ) {
      return NextResponse.json({ error: "USER_NOT_FOUND" }, { status: 404 });
    }

    return NextResponse.json({ error: "SERVER_ERROR" }, { status: 500 });
  }
}

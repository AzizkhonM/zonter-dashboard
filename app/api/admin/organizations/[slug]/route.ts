import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireAdminApi } from "@/lib/page-auth";
import { unexpectedError } from "@/lib/database-error";
import { logError } from "@/lib/safe-log";
import { sendOrganizationEmail } from "@/lib/organization-email";

type Params = {
  params: Promise<{
    slug: string;
  }>;
};

const allowedStatuses = ["ACTIVE", "SUSPENDED", "ARCHIVED"] as const;

type OrganizationStatus = (typeof allowedStatuses)[number];

export async function GET(_request: Request, { params }: Params) {
  const headers = { "Cache-Control": "private, no-store" };

  try {
    const admin = await requireAdminApi();
    if (admin instanceof Response) {
      admin.headers.set("Cache-Control", headers["Cache-Control"]);
      return admin;
    }

    const { slug } = await params;

    const organization = await prisma.organization.findUnique({
      where: {
        slug,
      },
      select: {
        id: true,
        name: true,
        slug: true,
        description: true,
        logoUrl: true,
        type: true,
        status: true,
        affiliatedOrganization: true,
        website: true,
        country: true,
        region: true,
        city: true,
        createdAt: true,
        updatedAt: true,

        members: {
          orderBy: {
            joinedAt: "asc",
          },
          select: {
            id: true,
            role: true,
            joinedAt: true,
            user: {
              select: {
                id: true,
                name: true,
                email: true,
                authProvider: true,
                isActive: true,
              },
            },
          },
        },

        _count: {
          select: {
            members: true,
          },
        },
      },
    });

    if (!organization) {
      return NextResponse.json(
        { error: "ORGANIZATION_NOT_FOUND" },
        { status: 404, headers },
      );
    }

    return NextResponse.json(
      {
        success: true,
        organization,
      },
      { headers },
    );
  } catch (error) {
    logError("GET_ADMIN_ORGANIZATION_ERROR", error);

    const { error: code, status } = unexpectedError(error);

    return NextResponse.json({ error: code }, { status, headers });
  }
}

export async function PATCH(request: Request, { params }: Params) {
  const headers = { "Cache-Control": "private, no-store" };

  try {
    // =========================================================
    // AUTHENTICATION
    // =========================================================

    const admin = await requireAdminApi();
    if (admin instanceof Response) {
      admin.headers.set("Cache-Control", headers["Cache-Control"]);
      return admin;
    }

    // =========================================================
    // ORGANIZATION
    // =========================================================

    const { slug } = await params;

    const organization = await prisma.organization.findUnique({
      where: {
        slug,
      },
      select: {
        id: true,
        status: true,
      },
    });

    if (!organization) {
      return NextResponse.json(
        { error: "ORGANIZATION_NOT_FOUND" },
        { status: 404, headers },
      );
    }

    // =========================================================
    // REQUEST BODY
    // =========================================================

    let body: {
      status?: unknown;
      expectedStatus?: unknown;
      reason?: unknown;
    } | null;

    try {
      body = await request.json();
    } catch {
      body = null;
    }

    // Valid JSON can also be null, a list or plain text.
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return NextResponse.json(
        { error: "INVALID_REQUEST_BODY" },
        { status: 400, headers },
      );
    }

    const status = body.status;

    if (
      typeof status !== "string" ||
      !allowedStatuses.includes(status as OrganizationStatus)
    ) {
      return NextResponse.json(
        { error: "INVALID_STATUS" },
        { status: 400, headers },
      );
    }

    const newStatus = status as OrganizationStatus;

    // The status the administrator was looking at.
    const expectedStatus = allowedStatuses.find(
      (allowed) => allowed === body.expectedStatus,
    );

    if (!expectedStatus) {
      return NextResponse.json(
        { error: "INVALID_REQUEST_BODY" },
        { status: 400, headers },
      );
    }

    const reason = typeof body.reason === "string" ? body.reason.trim() : "";

    // =========================================================
    // OUTDATED PAGE
    // =========================================================

    if (organization.status !== expectedStatus) {
      return NextResponse.json(
        { error: "STATUS_CHANGED_CONCURRENTLY" },
        { status: 409, headers },
      );
    }

    // =========================================================
    // SAME STATUS
    // =========================================================

    if (organization.status === newStatus) {
      return NextResponse.json(
        { error: "STATUS_ALREADY_SET" },
        { status: 400, headers },
      );
    }

    // =========================================================
    // VALID STATUS TRANSITIONS
    // =========================================================

    const validTransitions: Record<OrganizationStatus, OrganizationStatus[]> = {
      ACTIVE: ["SUSPENDED", "ARCHIVED"],
      SUSPENDED: ["ACTIVE", "ARCHIVED"],
      ARCHIVED: ["ACTIVE"],
    };

    if (!validTransitions[organization.status].includes(newStatus)) {
      return NextResponse.json(
        { error: "INVALID_STATUS_TRANSITION" },
        { status: 400, headers },
      );
    }

    // =========================================================
    // REASON
    // =========================================================

    if ((newStatus === "SUSPENDED" || newStatus === "ARCHIVED") && !reason) {
      return NextResponse.json(
        { error: "REASON_REQUIRED" },
        { status: 400, headers },
      );
    }

    // =========================================================
    // UPDATE STATUS
    // =========================================================

    // Only if the status is still the expected one. Everything needed
    // later is read here too: a failed read undoes the change.
    const updatedOrganization = await prisma.$transaction(async (tx) => {
      const { count } = await tx.organization.updateMany({
        where: {
          id: organization.id,
          status: expectedStatus,
        },
        data: {
          status: newStatus,
        },
      });

      if (count === 0) return null;

      return tx.organization.findUniqueOrThrow({
        where: {
          id: organization.id,
        },
        select: {
          id: true,
          name: true,
          slug: true,
          status: true,
          locale: true,
          updatedAt: true,

          members: {
            where: {
              role: "OWNER",
            },
            select: {
              userId: true,
              user: {
                select: {
                  email: true,
                },
              },
            },
            take: 1,
          },
        },
      });
    });

    if (!updatedOrganization) {
      return NextResponse.json(
        { error: "STATUS_CHANGED_CONCURRENTLY" },
        { status: 409, headers },
      );
    }

    // =========================================================
    // NOTIFICATION
    // =========================================================

    let notificationType:
      | "ORGANIZATION_SUSPENDED"
      | "ORGANIZATION_ARCHIVED"
      | "ORGANIZATION_RESTORED";

    if (newStatus === "SUSPENDED") {
      notificationType = "ORGANIZATION_SUSPENDED";
    } else if (newStatus === "ARCHIVED") {
      notificationType = "ORGANIZATION_ARCHIVED";
    } else {
      notificationType = "ORGANIZATION_RESTORED";
    }

    const notificationMetadata =
      newStatus === "ACTIVE"
        ? {
            organizationName: updatedOrganization.name,
          }
        : {
            organizationName: updatedOrganization.name,
            reason,
          };

    try {
      const owner = updatedOrganization.members[0];

      if (owner) {
        await prisma.notification.create({
          data: {
            userId: owner.userId,
            organizationId: updatedOrganization.id,
            type: notificationType,
            metadata: notificationMetadata,
          },
        });
      }
    } catch (error) {
      logError("ORGANIZATION_STATUS_NOTIFICATION_ERROR", error);
    }

    // =========================================================
    // EMAIL
    // =========================================================

    try {
      const owner = updatedOrganization.members[0]?.user;

      if (owner?.email) {
        await sendOrganizationEmail({
          email: owner.email,
          organizationName: updatedOrganization.name,
          locale: updatedOrganization.locale.toLowerCase() as
            "uz" | "en" | "ru",
          type:
            newStatus === "SUSPENDED"
              ? "SUSPENDED"
              : newStatus === "ARCHIVED"
                ? "ARCHIVED"
                : "RESTORED",
          reason:
            newStatus === "SUSPENDED" || newStatus === "ARCHIVED"
              ? reason
              : undefined,
        });
      }
    } catch (error) {
      logError("ORGANIZATION_STATUS_EMAIL_ERROR", error);
    }

    // =========================================================
    // RESPONSE
    // =========================================================

    return NextResponse.json(
      {
        success: true,
        organization: {
          id: updatedOrganization.id,
          name: updatedOrganization.name,
          slug: updatedOrganization.slug,
          status: updatedOrganization.status,
          updatedAt: updatedOrganization.updatedAt,
        },
      },
      { headers },
    );
  } catch (error) {
    logError("PATCH_ADMIN_ORGANIZATION_ERROR", error);

    const { error: code, status } = unexpectedError(error);

    return NextResponse.json({ error: code }, { status, headers });
  }
}

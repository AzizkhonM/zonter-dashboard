import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";

import { prisma } from "@/lib/prisma";
import { requireAdminApi } from "@/lib/page-auth";
import { unexpectedError } from "@/lib/database-error";
import { logError } from "@/lib/safe-log";
import { sendOrganizationEmail } from "@/lib/organization-email";
import { createSlugBase } from "@/lib/organization-slug";

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const headers = { "Cache-Control": "private, no-store" };

  try {
    // 1. SUPER_ADMIN only
    const admin = await requireAdminApi();
    if (admin instanceof Response) {
      admin.headers.set("Cache-Control", headers["Cache-Control"]);
      return admin;
    }

    const { id } = await params;

    if (!id) {
      return NextResponse.json(
        { error: "REQUEST_NOT_FOUND" },
        { status: 404, headers },
      );
    }

    // 2. Request body
    let body: {
      action?: unknown;
      reviewNote?: unknown;
    } | null;

    try {
      body = await req.json();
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

    // Both may be missing: the checks below decide when that is allowed.
    if (
      (body.action !== undefined && typeof body.action !== "string") ||
      (body.reviewNote !== undefined && typeof body.reviewNote !== "string")
    ) {
      return NextResponse.json(
        { error: "INVALID_REQUEST_BODY" },
        { status: 400, headers },
      );
    }

    const action = body.action?.trim();
    const reviewNote = body.reviewNote?.trim() || null;

    if (action !== "approve" && action !== "reject") {
      return NextResponse.json(
        { error: "INVALID_ACTION" },
        { status: 400, headers },
      );
    }

    // 3. Reject requires a reason
    if (action === "reject" && !reviewNote) {
      return NextResponse.json(
        { error: "REVIEW_NOTE_REQUIRED" },
        { status: 400, headers },
      );
    }

    // 4. Find request
    const organizationRequest = await prisma.organizationRequest.findUnique({
      where: {
        id,
      },
    });

    if (!organizationRequest) {
      return NextResponse.json(
        { error: "REQUEST_NOT_FOUND" },
        { status: 404, headers },
      );
    }

    if (organizationRequest.status !== "PENDING") {
      return NextResponse.json(
        { error: "REQUEST_ALREADY_REVIEWED" },
        { status: 409, headers },
      );
    }

    // =========================================================
    // REJECT
    // =========================================================

    if (action === "reject") {
      // Everything needed later is read here too, so nothing can fail between
      // saving the review and answering. A failed read undoes the rejection.
      const updatedRequest = await prisma.$transaction(async (tx) => {
        const { count } = await tx.organizationRequest.updateMany({
          where: {
            id,
            status: "PENDING",
          },
          data: {
            status: "REJECTED",
            reviewedById: admin.userId,
            reviewedAt: new Date(),
            reviewNote,
          },
        });

        if (count === 0) {
          throw new Error("REQUEST_ALREADY_REVIEWED");
        }

        return tx.organizationRequest.findUniqueOrThrow({
          where: {
            id,
          },
          select: {
            id: true,
            status: true,
            reviewedAt: true,
            reviewNote: true,
            name: true,
            locale: true,
            user: {
              select: {
                id: true,
                email: true,
              },
            },
          },
        });
      });

      // Without an account there is nobody to tell.
      const { user } = updatedRequest;

      if (user) {
        // The review is already saved, so a failure here must not look like one.
        try {
          await prisma.notification.create({
            data: {
              userId: user.id,
              type: "ORGANIZATION_REJECTED",
              metadata: {
                organizationName: updatedRequest.name,
                reason: updatedRequest.reviewNote,
              },
            },
          });
        } catch (error) {
          logError("REJECT_ORGANIZATION_NOTIFICATION_ERROR", error);
        }

        try {
          await sendOrganizationEmail({
            email: user.email,
            organizationName: updatedRequest.name,
            locale: updatedRequest.locale.toLowerCase() as "uz" | "en" | "ru",
            type: "REJECTED",
            reason: updatedRequest.reviewNote,
          });
        } catch (error) {
          logError("REJECT_ORGANIZATION_EMAIL_ERROR", error);
        }
      }

      return NextResponse.json(
        {
          success: true,
          action: "reject",
          request: {
            id: updatedRequest.id,
            status: updatedRequest.status,
            reviewedAt: updatedRequest.reviewedAt,
            reviewNote: updatedRequest.reviewNote,
          },
        },
        { headers },
      );
    }

    // =========================================================
    // APPROVE
    // =========================================================

    const result = await prisma.$transaction(async (tx) => {
      /*
       * 1. Approve the request, before anything else.
       *
       * The database lets only one review change a PENDING request; any other
       * waits and then finds it reviewed. If a later step fails, the
       * transaction also undoes this one.
       */
      const { count } = await tx.organizationRequest.updateMany({
        where: {
          id,
          status: "PENDING",
          userId: { not: null },
        },
        data: {
          status: "APPROVED",
          reviewedById: admin.userId,
          reviewedAt: new Date(),
        },
      });

      const currentRequest = await tx.organizationRequest.findUnique({
        where: {
          id,
        },
        include: {
          user: {
            select: {
              id: true,
              email: true,
            },
          },
        },
      });

      if (!currentRequest) {
        throw new Error("REQUEST_NOT_FOUND");
      }

      if (count === 0 && currentRequest.status !== "PENDING") {
        throw new Error("REQUEST_ALREADY_REVIEWED");
      }

      // An organization needs an owner.
      const owner = currentRequest.user;

      if (count === 0 || !owner) {
        throw new Error("APPLICANT_NOT_FOUND");
      }

      // Generate unique organization slug
      const baseSlug = createSlugBase(
        currentRequest.name,
        currentRequest.country,
      );

      if (!baseSlug) {
        throw new Error("INVALID_SLUG");
      }

      let slug = baseSlug;
      let counter = 2;

      while (true) {
        const existingOrganization = await tx.organization.findUnique({
          where: {
            slug,
          },
          select: {
            id: true,
          },
        });

        if (!existingOrganization) {
          break;
        }

        slug = `${baseSlug}-${counter}`;
        counter++;
      }

      // 2. Create Organization
      const organization = await tx.organization.create({
        data: {
          name: currentRequest.name,
          slug,
          description: currentRequest.description,
          logoUrl: currentRequest.logoUrl,
          type: currentRequest.type,
          locale: currentRequest.locale,
          affiliatedOrganization: currentRequest.affiliatedOrganization,
          website: currentRequest.website,
          country: currentRequest.country,
          region: currentRequest.region,
          city: currentRequest.city,
        },
      });

      // 3. Create OWNER membership
      await tx.organizationMember.create({
        data: {
          organizationId: organization.id,
          userId: owner.id,
          role: "OWNER",
        },
      });

      return {
        organization,
        owner,
        request: currentRequest,
      };
    });

    // The review is already saved, so a failure here must not look like one.
    try {
      await prisma.notification.create({
        data: {
          userId: result.owner.id,
          organizationId: result.organization.id,
          type: "ORGANIZATION_APPROVED",
          metadata: {
            organizationName: result.organization.name,
          },
        },
      });
    } catch (error) {
      logError("APPROVE_ORGANIZATION_NOTIFICATION_ERROR", error);
    }

    try {
      await sendOrganizationEmail({
        email: result.owner.email,
        organizationName: result.organization.name,
        locale: result.organization.locale.toLowerCase() as "uz" | "en" | "ru",
        type: "APPROVED",
      });
    } catch (error) {
      logError("APPROVE_ORGANIZATION_EMAIL_ERROR", error);
    }

    return NextResponse.json(
      {
        success: true,
        action: "approve",
        organization: {
          id: result.organization.id,
          name: result.organization.name,
          slug: result.organization.slug,
        },
        request: {
          id: result.request.id,
          status: result.request.status,
          reviewedAt: result.request.reviewedAt,
        },
      },
      { headers },
    );
  } catch (error) {
    logError("REVIEW_ORGANIZATION_REQUEST_ERROR", error);

    if (error instanceof Error) {
      if (error.message === "REQUEST_NOT_FOUND") {
        return NextResponse.json(
          { error: "REQUEST_NOT_FOUND" },
          { status: 404, headers },
        );
      }

      if (error.message === "REQUEST_ALREADY_REVIEWED") {
        return NextResponse.json(
          { error: "REQUEST_ALREADY_REVIEWED" },
          { status: 409, headers },
        );
      }

      if (error.message === "APPLICANT_NOT_FOUND") {
        return NextResponse.json(
          { error: "APPLICANT_NOT_FOUND" },
          { status: 409, headers },
        );
      }

      if (error.message === "INVALID_SLUG") {
        return NextResponse.json(
          { error: "INVALID_SLUG" },
          { status: 400, headers },
        );
      }
    }

    // Prisma unique constraint
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      return NextResponse.json(
        { error: "ORGANIZATION_ALREADY_EXISTS" },
        { status: 409, headers },
      );
    }

    const { error: code, status } = unexpectedError(error);

    return NextResponse.json({ error: code }, { status, headers });
  }
}

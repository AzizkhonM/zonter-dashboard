import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireAdminApi } from "@/lib/page-auth";
import { unexpectedError } from "@/lib/database-error";
import { logError } from "@/lib/safe-log";

export async function GET() {
  const headers = { "Cache-Control": "private, no-store" };

  try {
    const admin = await requireAdminApi();
    if (admin instanceof Response) {
      admin.headers.set("Cache-Control", headers["Cache-Control"]);
      return admin;
    }

    const organizations = await prisma.organization.findMany({
      orderBy: {
        createdAt: "desc",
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
          where: {
            role: "OWNER",
          },
          select: {
            user: {
              select: {
                id: true,
                name: true,
                email: true,
              },
            },
          },
          take: 1,
        },

        _count: {
          select: {
            members: true,
          },
        },
      },
    });

    const result = organizations.map((organization) => ({
      ...organization,
      owner: organization.members[0]?.user ?? null,
      members: undefined,
    }));

    return NextResponse.json(
      {
        success: true,
        organizations: result,
      },
      { headers },
    );
  } catch (error) {
    logError("GET_ADMIN_ORGANIZATIONS_ERROR", error);

    const { error: code, status } = unexpectedError(error);

    return NextResponse.json({ error: code }, { status, headers });
  }
}

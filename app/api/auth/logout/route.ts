import { NextResponse } from "next/server"
import { clearSessionCookie } from "@/lib/session-cookie"

export async function POST(req: Request) {
  // Other websites must not sign the user out. Only browsers send this header.
  const site = req.headers.get("sec-fetch-site")
  if (site !== null && site !== "same-origin") {
    return NextResponse.json({ error: "FORBIDDEN" }, { status: 403 })
  }

  const res = NextResponse.json({ success: true })

  clearSessionCookie(res.cookies)

  return res
}
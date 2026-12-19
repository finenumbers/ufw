import { NextResponse } from "next/server";

import { requireApiSession } from "@/lib/api-auth";
import { verifyExportToken } from "@/lib/export-token";
import { sanitizeExportError } from "@/lib/errors/sanitize";
import { assertRateLimit } from "@/lib/rate-limit";
import { serializeServersConfigFile } from "@/lib/servers/config-format";
import { buildServersConfigExport } from "@/server/services/server-config.service";

const NO_STORE_HEADERS = { "Cache-Control": "private, no-store" } as const;

export async function POST(request: Request) {
  const authResult = await requireApiSession();
  if (authResult instanceof NextResponse) {
    return authResult;
  }

  const rateLimit = assertRateLimit(`config-export-download:${authResult.session.user.id}`, {
    limit: 10,
    windowMs: 60_000,
  });
  if (!rateLimit.allowed) {
    return NextResponse.json(
      { error: "Too many export attempts. Please try again later." },
      { status: 429, headers: NO_STORE_HEADERS },
    );
  }

  const token = request.headers.get("x-export-token")?.trim();
  if (!token || !verifyExportToken(token, authResult.session.user.id)) {
    return NextResponse.json(
      { error: "Export confirmation required" },
      { status: 403, headers: NO_STORE_HEADERS },
    );
  }

  try {
    const { data, filename } = await buildServersConfigExport(authResult.session.user.id);
    const body = serializeServersConfigFile(data);

    return new NextResponse(body, {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`,
        ...NO_STORE_HEADERS,
      },
    });
  } catch (error) {
    return NextResponse.json(
      { error: sanitizeExportError(error) },
      { status: 500, headers: NO_STORE_HEADERS },
    );
  }
}

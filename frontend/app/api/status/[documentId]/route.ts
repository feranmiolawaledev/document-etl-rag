import { NextRequest, NextResponse } from "next/server";

const FASTAPI_URL = process.env.FASTAPI_URL ?? "http://127.0.0.1:8000";

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ documentId: string }> }
) {
  const { documentId } = await params;
  try {
    const res = await fetch(`${FASTAPI_URL}/status/${documentId}`, {
      cache: "no-store",
      headers: {
        ...(process.env.BACKEND_API_SECRET ? { "X-Api-Key": process.env.BACKEND_API_SECRET } : {}),
      },
    });
    const data = await res.json();
    return NextResponse.json(data, { status: res.status });
  } catch {
    return NextResponse.json({ status: "processing", chunks: 0 }, { status: 200 });
  }
}

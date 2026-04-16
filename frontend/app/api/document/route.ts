import { NextRequest, NextResponse } from "next/server";
import { Storage } from "@google-cloud/storage";

const storage = process.env.GCP_SERVICE_ACCOUNT_KEY
  ? new Storage({
      projectId: JSON.parse(process.env.GCP_SERVICE_ACCOUNT_KEY).project_id,
      credentials: JSON.parse(process.env.GCP_SERVICE_ACCOUNT_KEY),
    })
  : new Storage(); // Falls back to ADC for local development
const BUCKET_NAME = process.env.GCS_BUCKET_NAME;

export async function GET(req: NextRequest) {
  try {
    if (!BUCKET_NAME) {
      return NextResponse.json(
        { error: "GCS_BUCKET_NAME environment variable is not set." },
        { status: 500 }
      );
    }

    const { searchParams } = new URL(req.url);
    const fileName = searchParams.get("name");
    const deviceId = searchParams.get("deviceId");

    if (!fileName) {
      return NextResponse.json(
        { error: "No document name provided" },
        { status: 400 }
      );
    }

    const bucket = storage.bucket(BUCKET_NAME);
    const gcsFile = bucket.file(fileName);

    const [exists] = await gcsFile.exists();
    if (!exists) {
      return NextResponse.json(
        { error: "File not found in storage" },
        { status: 404 }
      );
    }

    // ── Tenant Isolation Check ───────────────────────────────────────
    // Verify that the requested deviceId perfectly matches the file's owner.
    const [metadata] = await gcsFile.getMetadata();
    const gcsDeviceId = metadata?.metadata?.device_id;
    
    // Fallback allows 'anonymous' if no structured metadata exists (legacy docs).
    if (gcsDeviceId && gcsDeviceId !== "anonymous" && gcsDeviceId !== deviceId) {
      console.error(`🚨 [Security] Unauthorized access attempt! File '${fileName}' belongs to '${gcsDeviceId}', but requested by '${deviceId}'.`);
      return NextResponse.json(
        { error: "Unauthorized. You do not have permission to view this document." },
        { status: 403 }
      );
    }
    // ─────────────────────────────────────────────────────────────────

    // Download the file from GCS into a buffer (Term sheets are small enough for this)
    const [buffer] = await gcsFile.download();

    return new Response(buffer as unknown as BodyInit, {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `inline; filename="${encodeURIComponent(fileName)}"`,
      },
    });
  } catch (error: any) {
    console.error("Error retrieving document from GCS:", error);
    return NextResponse.json(
      { error: "Failed to retrieve document." },
      { status: 500 }
    );
  }
}

import { NextRequest, NextResponse } from "next/server";
import { Storage } from "@google-cloud/storage";
import crypto from "crypto";

// Raise Vercel's default 4.5 MB body limit to match our 10 MB document cap
export const config = {
  api: { bodyParser: { sizeLimit: "10mb" } },
};



const storage = process.env.GCP_SERVICE_ACCOUNT_KEY
  ? new Storage({
      projectId: JSON.parse(process.env.GCP_SERVICE_ACCOUNT_KEY).project_id,
      credentials: JSON.parse(process.env.GCP_SERVICE_ACCOUNT_KEY),
    })
  : new Storage(); // Falls back to ADC (gcloud auth) for local development

const BUCKET_NAME = process.env.GCS_BUCKET_NAME;

export async function POST(req: NextRequest) {
  try {
    if (!BUCKET_NAME) {
      return NextResponse.json(
        { error: "GCS_BUCKET_NAME environment variable is not set." },
        { status: 500 }
      );
    }

    const formData = await req.formData();
    const file = formData.get("file") as File | null;
    const deviceId = formData.get("device_id") as string | null;

    if (!file) {
      console.warn("⚠️ [Upload] Request received but no file was provided in FormData.");
      return NextResponse.json({ error: "No file provided" }, { status: 400 });
    }

    const MAX_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB
    if (file.size > MAX_SIZE_BYTES) {
      console.warn(`⚠️ [Upload] Rejected: file size ${(file.size / 1024 / 1024).toFixed(1)} MB exceeds 10 MB limit.`);
      return NextResponse.json(
        { error: `File exceeds the 10 MB size limit (${(file.size / 1024 / 1024).toFixed(1)} MB uploaded).` },
        { status: 413 }
      );
    }

    console.log(`📥 [Upload] Received file: '${file.name}' (${Math.round(file.size / 1024)} KB)`);

    // Generate a secure UUID to prevent file name collisions and path traversal attacks
    const documentId = crypto.randomUUID();
    const storageFileName = `${documentId}.pdf`;

    const bucket = storage.bucket(BUCKET_NAME);
    const gcsFile = bucket.file(storageFileName);

    // Convert Web File to Node.js Buffer
    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    // Upload to GCS.
    // The GCS bucket notification triggers a Pub/Sub topic → push subscription
    // which delivers an OIDC-authenticated POST to the backend /process-pdf.
    // No direct backend call is needed here.
    console.log("☁️ [Upload] Streaming buffer to Google Cloud Storage...");
    await gcsFile.save(buffer, {
      contentType: file.type || "application/pdf",
      resumable: false,
      metadata: {
        metadata: {
          device_id: deviceId || "anonymous",
          originalName: file.name,
        },
      },
    });

    console.log(
      `✅ [Upload] '${file.name}' saved to GCS as '${storageFileName}'. Pub/Sub will trigger backend ingestion.`
    );

    return NextResponse.json({
      message: "File uploaded successfully",
      id: documentId,
      originalName: file.name,
    });
  } catch (error: any) {
    console.error("Error uploading to GCS:", error);
    return NextResponse.json(
      { error: "Failed to upload file to Google Cloud Storage.", details: error.message },
      { status: 500 }
    );
  }
}

import { NextRequest } from "next/server";

const FASTAPI_URL = process.env.FASTAPI_URL ?? "http://127.0.0.1:8000";

export async function POST(req: NextRequest) {
  const { messages, document_id, device_id } = await req.json();
  // We still extract `document_id` from the Next.js React UI payload because we haven't changed the frontend React code yet, but we will send it to Python as `file_id` to bypass the LlamaIndex conflict.
  const latestMessage = messages[messages.length - 1];

  console.log(`💬 [Chat API] Forwarding chat to FastAPI... File ID: '${document_id}', Device ID: '${device_id}' Query: '${latestMessage?.content}'`);

  const fastapiRes = await fetch(`${FASTAPI_URL}/chat`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(process.env.BACKEND_API_SECRET ? { "X-Api-Key": process.env.BACKEND_API_SECRET } : {}),
    },
    body: JSON.stringify({ messages, file_id: document_id, device_id }),
  });

  if (!fastapiRes.ok || !fastapiRes.body) {
    console.error(`❌ [Chat API] FastAPI returned error status: ${fastapiRes.status}`);
    return new Response(
      JSON.stringify({ error: "Backend error", status: fastapiRes.status }),
      { status: fastapiRes.status, headers: { "Content-Type": "application/json" } }
    );
  }

  // Pipe the FastAPI SSE stream through a TransformStream to extract raw text.
  console.log("🔄 [Chat API] Established stream with FastAPI. Piping chunks via TransformStream...");

  let buffer = "";
  const transformStream = new TransformStream({
    transform(chunk, controller) {
      // chunk is a Uint8Array. Decode it to string.
      buffer += new TextDecoder().decode(chunk);
      // It might contain multiple "data: { ... }\n\n" blocks.
      const lines = buffer.split("\n");
      // Keep the last incomplete line in the buffer
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        if (line.startsWith("data: ") && line !== "data: [DONE]") {
          try {
            const dataStr = line.slice(6);
            const parsed = JSON.parse(dataStr);
            if (parsed.text) {
              const vSDKLine = `0:${JSON.stringify(parsed.text)}\n`;
              controller.enqueue(new TextEncoder().encode(vSDKLine));
            }
          } catch (e) {
            console.warn("⚠️ [Chat API] Dropped partial JSON chunk parsing.");
          }
        } else if (line === "data: [DONE]") {
          console.log("🏁 [Chat API] Received [DONE] from FastAPI stream.");
        }
      }
    },
  });

  return new Response(fastapiRes.body.pipeThrough(transformStream), {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}

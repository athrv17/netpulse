import { dashboardApiFetch } from "@/lib/dashboard-api";

/**
 * Proxies the assistant chat to the API and streams the response back. The browser never sees the
 * HttpOnly session cookie or the API origin: this handler forwards the session and project headers.
 */
export async function POST(request: Request): Promise<Response> {
  const body = await request.text();
  if (body.length > 256 * 1024) {
    return Response.json({ error: "Request too large" }, { status: 413 });
  }
  const upstream = await dashboardApiFetch("/api/ai/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    signal: request.signal,
  });
  const headers = new Headers({ "Cache-Control": "no-store" });
  const contentType = upstream.headers.get("content-type");
  if (contentType) headers.set("Content-Type", contentType);
  const vercelHeader = upstream.headers.get("x-vercel-ai-ui-message-stream");
  if (vercelHeader) headers.set("x-vercel-ai-ui-message-stream", vercelHeader);
  return new Response(upstream.body, { status: upstream.status, headers });
}

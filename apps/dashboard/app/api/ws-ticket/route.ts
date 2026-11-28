import { dashboardApiFetch } from "@/lib/dashboard-api";
import { resolveDeviceStreamUrl } from "@/lib/device-stream-url";

/**
 * Issues a WebSocket ticket for the current session and project. The browser never sees the
 * HttpOnly session cookie: this handler forwards it to the API and returns only the ticket and
 * the socket URL to connect to.
 */
export async function POST(): Promise<Response> {
  const upstream = await dashboardApiFetch("/api/ws-ticket", { method: "POST" });
  const text = await upstream.text();
  if (!upstream.ok) {
    return new Response(text || JSON.stringify({ error: "Ticket request failed" }), {
      status: upstream.status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  }
  const data = JSON.parse(text) as { ticket: string; expiresInMs: number; path: string };
  return Response.json(
    { ticket: data.ticket, expiresInMs: data.expiresInMs, url: resolveDeviceStreamUrl(data.path) },
    { headers: { "Cache-Control": "no-store" } }
  );
}

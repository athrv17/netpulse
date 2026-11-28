import { API_BASE_URL } from "@/lib/api-url";

/**
 * WebSocket origin for live device updates. `NEXT_PUBLIC_NETPULSE_WS_URL` wins (needed when the
 * browser reaches the API through a different host than the dashboard server does); otherwise
 * the server-side API_URL is converted from http(s) to ws(s).
 */
export function resolveDeviceStreamUrl(path: string, env: NodeJS.ProcessEnv = process.env, apiBase: string = API_BASE_URL): string {
  const explicit = env.NEXT_PUBLIC_NETPULSE_WS_URL?.trim();
  const origin = (explicit || apiBase.replace(/^http(s?):\/\//i, "ws$1://")).replace(/\/$/, "");
  return `${origin}${path.startsWith("/") ? path : `/${path}`}`;
}

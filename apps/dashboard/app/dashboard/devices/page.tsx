import { deviceAction } from "./actions";
import { DevicesClient } from "./DevicesClient";
export const dynamic = "force-dynamic";
export default async function DevicesPage({ searchParams }: { searchParams: Promise<{ device?: string }> }) {
  const params = await searchParams;
  try {
    const data = await deviceAction("GET");
    return <DevicesClient initial={data} highlight={params.device ?? null} />;
  } catch {
    return <p role="alert">Unable to load devices. Check your project selection and API connection.</p>;
  }
}

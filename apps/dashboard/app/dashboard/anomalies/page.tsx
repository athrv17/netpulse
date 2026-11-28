import { aiStatusAction, anomalyAction } from "./actions";
import { AnomaliesClient } from "./AnomaliesClient";
export const dynamic = "force-dynamic";
export default async function AnomaliesPage() {
  try {
    const [data, ai] = await Promise.all([anomalyAction(24 * 60), aiStatusAction().catch(() => null)]);
    return <AnomaliesClient initial={data} ai={ai} />;
  } catch {
    return <p role="alert">Unable to load anomalies. Check your project selection and API connection.</p>;
  }
}

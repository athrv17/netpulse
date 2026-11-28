import { aiStatusAction } from "../anomalies/actions";
import { AssistantPanel } from "./AssistantPanel";
export const dynamic = "force-dynamic";
export default async function AssistantPage() {
  try {
    const status = await aiStatusAction();
    return <AssistantPanel status={status} />;
  } catch {
    return <p role="alert">Unable to reach the API. Check your project selection and API connection.</p>;
  }
}

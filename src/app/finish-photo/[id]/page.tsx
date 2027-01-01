import { getAppUrl } from "@/server/app-url";
import { FinishPhoto } from "./finish";

export default async function PhotoPage({ params }: { params: Promise<{ id: string }> }) {
  return <FinishPhoto id={(await params).id} appUrl={getAppUrl()} />;
}

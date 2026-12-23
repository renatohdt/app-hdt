import { AdminCoachingProtocol } from "@/components/admin-coaching-protocol";

export const dynamic = "force-dynamic";

export default async function AdminProtocoloPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <AdminCoachingProtocol id={id} />;
}

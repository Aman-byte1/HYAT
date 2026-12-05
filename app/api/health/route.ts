import { NextResponse } from 'next/server';
import { getHealthStatus } from '@/lib/telemetry';

export const dynamic = 'force-dynamic';

export async function GET() {
  const health = await getHealthStatus();
  return NextResponse.json(health);
}

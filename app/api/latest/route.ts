import { NextResponse } from 'next/server';
import { getLatestFeed } from '@/lib/telemetry';

export const dynamic = 'force-dynamic';

export async function GET() {
  const latest = await getLatestFeed();
  return NextResponse.json({ latest });
}

import { NextResponse } from 'next/server';
import { APP_VERSION } from '@/lib/telemetry';

export async function GET() {
  return NextResponse.json({ version: APP_VERSION, firmware: 'v6.0' });
}

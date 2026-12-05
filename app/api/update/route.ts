import { handleTelemetryIngest } from '@/lib/ingestHandler';

export async function GET(request: Request) {
  return handleTelemetryIngest(request, false);
}

export async function POST(request: Request) {
  return handleTelemetryIngest(request, false);
}

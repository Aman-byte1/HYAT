import { handleTelemetryIngest } from '@/lib/ingestHandler';

export async function GET(request: Request) {
  return handleTelemetryIngest(request, true);
}

export async function POST(request: Request) {
  return handleTelemetryIngest(request, true);
}

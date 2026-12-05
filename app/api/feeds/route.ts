import { NextResponse } from 'next/server';
import { getLocalFeeds, TelemetryEntry } from '@/lib/telemetry';

export const dynamic = 'force-dynamic';

function normalizeThingSpeakFeed(feed: Record<string, unknown>, idx: number): TelemetryEntry {
  const f1 = feed.field1 != null ? String(feed.field1) : null;
  const f2 = feed.field2 != null ? String(feed.field2) : null;
  const f3 = feed.field3 != null ? String(feed.field3) : null;
  const f4 = feed.field4 != null ? String(feed.field4) : null;
  const f5 = feed.field5 != null ? String(feed.field5) : null;
  const f6 = feed.field6 != null ? String(feed.field6) : null;
  const f7 = feed.field7 != null ? String(feed.field7) : '0';
  const f8 = feed.field8 != null ? String(feed.field8) : '20';
  const status = typeof feed.status === 'string' ? feed.status : '';

  // Legacy HYAT ThingSpeak channel (3229956) puts Voltage in field1, Oil in field2, Temp in field3, Quality in field4
  const isLegacySinglePhase = f1 !== null && f5 === null && f6 === null && !status.includes('|I=');
  if (isLegacySinglePhase) {
    const tempVal = f3 !== null && !Number.isNaN(Number(f3)) ? Number(f3) : undefined;
    return {
      entry_id: Number(feed.entry_id) || idx + 1,
      created_at: String(feed.created_at || new Date().toISOString()),
      field1: f1,
      field2: f1,
      field3: f1,
      field4: f1,
      field5: f1,
      field6: f1,
      field7: '0',
      field8: '20',
      temperature_c: tempVal,
      status: status || 'PWR|OK',
      device: 'ThingSpeak',
    };
  }

  return {
    entry_id: Number(feed.entry_id) || idx + 1,
    created_at: String(feed.created_at || new Date().toISOString()),
    field1: f1,
    field2: f2,
    field3: f3,
    field4: f4,
    field5: f5,
    field6: f6,
    field7: f7,
    field8: f8,
    status,
    device: 'ThingSpeak',
  };
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const rawResults = Number.parseInt(searchParams.get('results') || '300', 10);
  const results = Number.isFinite(rawResults) ? Math.max(1, Math.min(rawResults, 20000)) : 300;
  const ch = (searchParams.get('ch') || '').trim();
  const apiKey = (searchParams.get('api_key') || '').trim();

  // If numeric ThingSpeak Channel ID is provided, proxy ThingSpeak cleanly
  if (ch && /^\d+$/.test(ch)) {
    try {
      const tsUrl = new URL(`https://api.thingspeak.com/channels/${ch}/feeds.json`);
      tsUrl.searchParams.set('results', String(Math.min(results, 8000)));
      if (apiKey) tsUrl.searchParams.set('api_key', apiKey);

      const res = await fetch(tsUrl.toString(), {
        cache: 'no-store',
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) {
        return NextResponse.json({ error: `ThingSpeak returned HTTP ${res.status}` }, { status: res.status });
      }
      const data = await res.json();
      const rawFeeds = Array.isArray(data.feeds) ? data.feeds : [];
      const feeds = rawFeeds.map((f: Record<string, unknown>, i: number) => normalizeThingSpeakFeed(f, i));
      return NextResponse.json({
        channel: data.channel || { id: Number(ch), name: `ThingSpeak Channel ${ch}` },
        feeds,
      });
    } catch {
      return NextResponse.json({ error: 'ThingSpeak unreachable' }, { status: 502 });
    }
  }

  const feeds = await getLocalFeeds(results);
  return NextResponse.json({
    channel: {
      id: 1,
      name: 'TX-001 Industrial Power Monitor (HYAT Cloud Server)',
      field1: 'L1 Upstream V',
      field2: 'L1 Downstream V',
      field3: 'L2 Upstream V',
      field4: 'L2 Downstream V',
      field5: 'L3 Upstream V',
      field6: 'L3 Downstream V',
      field7: 'Event Code',
      field8: 'GSM CSQ',
    },
    feeds,
  });
}

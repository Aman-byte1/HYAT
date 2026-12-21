import { NextResponse } from 'next/server';
import {
  checkDevice,
  cleanNum,
  getClientIp,
  isDuplicateTsk,
  markDeviceSeen,
  parseDevTs,
  storeTelemetryEntry,
  TelemetryEntry,
} from '@/lib/telemetry';

const MAX_CONTENT_LENGTH = 32 * 1024;
const DEFAULT_ID = process.env.TX_DEVICE_ID || 'TX-001';

function failText(status: number, text: string) {
  return new NextResponse(text, {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
}

async function parseIncoming(request: Request): Promise<{
  payload: Record<string, unknown> | null;
  raw: string;
  tooLarge?: boolean;
}> {
  const url = new URL(request.url);
  if (request.method === 'GET') {
    const queryObj = Object.fromEntries(url.searchParams.entries());
    const raw = url.search.startsWith('?') ? url.search.slice(1) : url.search;
    return { payload: queryObj, raw };
  }

  const rawText = await request.text();
  if (Buffer.byteLength(rawText, 'utf8') > MAX_CONTENT_LENGTH) {
    return { payload: null, raw: rawText, tooLarge: true };
  }

  const contentType = (request.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('application/json') || rawText.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(rawText);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { payload: parsed as Record<string, unknown>, raw: rawText };
      }
    } catch {
      return { payload: null, raw: rawText };
    }
  }

  if (contentType.includes('application/x-www-form-urlencoded') || rawText.includes('=')) {
    const params = new URLSearchParams(rawText);
    const formObj = Object.fromEntries(params.entries());
    if (Object.keys(formObj).length > 0) {
      return { payload: formObj, raw: rawText };
    }
  }

  const queryObj = Object.fromEntries(url.searchParams.entries());
  return { payload: Object.keys(queryObj).length > 0 ? queryObj : {}, raw: rawText };
}

export async function handleTelemetryIngest(request: Request, legacyReply: boolean) {
  const { payload, raw, tooLarge } = await parseIncoming(request);
  if (tooLarge) {
    return failText(413, 'ERR payload too large');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).length === 0) {
    return failText(400, 'ERR bad data');
  }

  const devId = String(payload.device || DEFAULT_ID);
  const ip = getClientIp(request.headers);
  const check = checkDevice(devId, payload, raw, ip);
  if (check.errorStatus) {
    return failText(check.errorStatus, check.errorText || 'ERR unauthorized');
  }

  const pick = (keys: string[], def = ''): unknown => {
    for (const k of keys) {
      if (k in payload && payload[k] !== '' && payload[k] !== undefined && payload[k] !== null) {
        return payload[k];
      }
    }
    return def;
  };

  let f1: string | null;
  let f2: string | null;
  let f3: string | null;
  let f4: string | null;
  let f5: string | null;
  let f6: string | null;
  let f7: string | null;
  let f8: string | null;
  let i1: string | null;
  let i2: string | null;
  let i3: string | null;
  let iN: string | null;
  let tempC: string | null;
  let pfV: string | null;
  let hzV: string | null;
  let vthdV: string | null;
  let ithdV: string | null;
  let kwhV: string | null;
  let loadPctV: string | null;
  let seqV: string;
  let al: number;

  try {
    f1 = cleanNum(pick(['field1', 'u1', 'v1']), 0, 1000);
    f2 = cleanNum(pick(['field2', 'd1', 'v2']), 0, 1000);
    f3 = cleanNum(pick(['field3', 'u2', 'v3']), 0, 1000);
    f4 = cleanNum(pick(['field4', 'd2', 'v4']), 0, 1000);
    f5 = cleanNum(pick(['field5', 'u3', 'v5']), 0, 1000);
    f6 = cleanNum(pick(['field6', 'd3', 'v6']), 0, 1000);
    f7 = cleanNum(pick(['field7', 'evt', 'code'], '0'), 0, 99);
    f8 = cleanNum(pick(['field8', 'csq'], '0'), -1, 99);
    i1 = cleanNum(pick(['i1']), 0, 5000);
    i2 = cleanNum(pick(['i2']), 0, 5000);
    i3 = cleanNum(pick(['i3']), 0, 5000);
    iN = cleanNum(pick(['in', 'n', 'i4']), 0, 5000);
    tempC = cleanNum(pick(['temperature_c', 'temp_c', 'temperature', 'temp', 'oil_temp']), -40, 200);
    pfV = cleanNum(pick(['pf']), 0, 1.05);
    hzV = cleanNum(pick(['freq', 'hz']), 40, 75);
    vthdV = cleanNum(pick(['vthd']), 0, 100);
    ithdV = cleanNum(pick(['ithd']), 0, 200);
    kwhV = cleanNum(pick(['kwh', 'energy_kwh']), 0, 100_000_000);
    loadPctV = cleanNum(pick(['load_pct', 'load']), 0, 10_000);
    seqV = String(pick(['seq'], '')).trim().slice(0, 16);
    al = Number.parseInt(String(pick(['al', 'alarm', 'ialarm'], '0')), 10);
    if (!Number.isInteger(al) || al < 0 || al > 255) {
      throw new Error('alarm');
    }
  } catch {
    return failText(400, 'ERR bad data');
  }

  let status = String(pick(['status'], '')).slice(0, 140);
  const hasCur = ['i1', 'i2', 'i3', 'in', 'n', 'i4'].some((k) => k in payload);
  if (!status.includes('|I=') && hasCur) {
    const prefix = status || 'PWR|OK';
    status = `${prefix}|I=${i1 || 'na'},${i2 || 'na'},${i3 || 'na'},${iN || 'na'},${al}`;
  }

  let created: string | null = null;
  let tsk: string | undefined;
  if (payload.ts) {
    created = parseDevTs(String(payload.ts));
    if (created) {
      tsk = `${devId}|${created}|${f7}|${status.slice(0, 40)}`;
      if (await isDuplicateTsk(tsk)) {
        markDeviceSeen(devId, check.token);
        if (legacyReply) {
          return NextResponse.json({ saved: true, duplicate: true }, { status: 200 });
        }
        return new NextResponse('OK', {
          status: 200,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      }
    }
  }

  if (!created) {
    created = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  }

  const entry: Omit<TelemetryEntry, 'entry_id'> = {
    created_at: created,
    received_at: new Date().toISOString(),
    field1: f1,
    field2: f2,
    field3: f3,
    field4: f4,
    field5: f5,
    field6: f6,
    field7: f7,
    field8: f8,
    status,
    device: devId,
  };

  if (tempC !== null) entry.temperature_c = Number(tempC);
  if (pfV !== null) entry.pf = Number(pfV);
  if (hzV !== null) entry.hz = Number(hzV);
  if (vthdV !== null) entry.vthd = Number(vthdV);
  if (ithdV !== null) entry.ithd = Number(ithdV);
  if (kwhV !== null) entry.kwh = Number(kwhV);
  if (loadPctV !== null) entry.load_pct = Number(loadPctV);
  if (seqV) entry.seq = seqV;
  if (tsk) entry.tsk = tsk;

  const savedEntry = await storeTelemetryEntry(entry);
  markDeviceSeen(devId, check.token);

  if (legacyReply) {
    return NextResponse.json({ saved: true, entry_id: savedEntry.entry_id, entry: savedEntry }, { status: 200 });
  }
  return new NextResponse('OK', {
    status: 200,
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
}

import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { prisma } from '@/lib/prisma';

export const APP_VERSION = '6.4.1-production';

const MAX_FEEDS = Number(process.env.TX_MAX_FEEDS || '20000');
const DEFAULT_ID = process.env.TX_DEVICE_ID || 'TX-001';
const MIN_GAP_S = Number(process.env.TX_MIN_GAP || '1.5');
const TRUST_PROXY = process.env.TX_TRUST_PROXY === '1';
const DEVICES_FILE = process.env.TX_DEVICES || path.join(process.cwd(), 'devices.json');

export interface TelemetryEntry {
  entry_id: number;
  received_at?: string;
  created_at: string;
  field1: string | null;
  field2: string | null;
  field3: string | null;
  field4: string | null;
  field5: string | null;
  field6: string | null;
  field7: string | null;
  field8: string | null;
  status: string;
  device: string;
  temperature_c?: number;
  pf?: number;
  hz?: number;
  vthd?: number;
  ithd?: number;
  kwh?: number;
  load_pct?: number;
  seq?: string;
  tsk?: string;
}

interface DeviceConfig {
  key?: string;
  open?: boolean;
  allow?: string[];
  require_sig?: boolean;
}

interface GlobalTelemetryState {
  startedAt: number;
  feeds: TelemetryEntry[];
  seen: Set<string>;
  lastSeen: Map<string, number>;
  replay: Map<string, [number, number]>;
  lastReq: Map<string, number>;
  tableReady: boolean;
  nextId: number;
}

const g = globalThis as unknown as { __tx001State?: GlobalTelemetryState };
if (!g.__tx001State) {
  g.__tx001State = {
    startedAt: Date.now(),
    feeds: [],
    seen: new Set<string>(),
    lastSeen: new Map<string, number>(),
    replay: new Map<string, [number, number]>(),
    lastReq: new Map<string, number>(),
    tableReady: false,
    nextId: 1,
  };
}
const state = g.__tx001State;

function loadDevicesMap(): Record<string, DeviceConfig> {
  if (process.env.TX_DEVICES_JSON) {
    try {
      const parsed = JSON.parse(process.env.TX_DEVICES_JSON);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, DeviceConfig>;
      }
    } catch {
      return {};
    }
  }
  try {
    if (fs.existsSync(DEVICES_FILE)) {
      const raw = fs.readFileSync(DEVICES_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, DeviceConfig>;
      }
    }
  } catch {
    return {};
  }
  return {};
}

function getDeviceConfig(devId: string): DeviceConfig | null {
  const devs = loadDevicesMap();
  if (Object.keys(devs).length > 0) {
    return devs[devId] ?? null;
  }
  const key = process.env.TX_KEY || '';
  if (key) {
    return devId === DEFAULT_ID ? { key } : null;
  }
  return { open: true };
}

export function getClientIp(headers: Headers): string {
  if (TRUST_PROXY) {
    const xff = headers.get('x-forwarded-for') || '';
    if (xff) return xff.split(',')[0].trim();
  }
  return (headers.get('x-real-ip') || headers.get('x-forwarded-for') || '127.0.0.1').split(',')[0].trim();
}

function ipInCidr(ip: string, cidr: string): boolean {
  const [netAddr, prefixStr] = cidr.split('/');
  const cleanIp = ip.replace(/^::ffff:/, '');
  const version = net.isIP(cleanIp);
  const netVersion = net.isIP(netAddr);
  if (!version || version !== netVersion) return false;
  if (!prefixStr) return cleanIp === netAddr;
  const prefix = Number(prefixStr);
  if (Number.isNaN(prefix)) return false;

  if (version === 4) {
    const toInt = (s: string) => s.split('.').reduce((acc, o) => (acc << 8) + Number(o), 0) >>> 0;
    const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
    return (toInt(cleanIp) & mask) === (toInt(netAddr) & mask);
  }
  return cleanIp === netAddr;
}

function ipAllowed(cfg: DeviceConfig, ip: string): boolean {
  const nets = cfg.allow || [];
  if (nets.length === 0) return true;
  return nets.some((n) => ipInCidr(ip, n));
}

function splitSig(raw: string): [string, string | null] {
  const i = raw.lastIndexOf('&sig=');
  return i < 0 ? [raw, null] : [raw.slice(0, i), raw.slice(i + 5)];
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export interface CheckResult {
  errorStatus?: number;
  errorText?: string;
  token?: [number, number] | null;
}

export function checkDevice(
  devId: string,
  payload: Record<string, unknown>,
  raw: string,
  ip: string
): CheckResult {
  const cfg = getDeviceConfig(devId);
  if (!cfg) {
    return { errorStatus: 401, errorText: 'ERR unknown device' };
  }
  if (!ipAllowed(cfg, ip)) {
    return { errorStatus: 403, errorText: 'ERR ip not allowed' };
  }
  const now = Date.now() / 1000;
  const lastReq = state.lastReq.get(devId) ?? 0;
  if (now - lastReq < MIN_GAP_S) {
    return { errorStatus: 429, errorText: 'ERR too fast' };
  }
  state.lastReq.set(devId, now);

  if (cfg.open) {
    return { token: null };
  }

  const key = cfg.key || '';
  const [body, sig] = splitSig(raw);
  if (sig) {
    const want = crypto.createHmac('sha256', key).update(body).digest('hex');
    if (!safeEqual(want, sig.toLowerCase())) {
      return { errorStatus: 401, errorText: 'ERR bad signature' };
    }
    const boot = Number(payload.boot);
    const ctr = Number(payload.ctr);
    if (!Number.isInteger(boot) || !Number.isInteger(ctr)) {
      return { errorStatus: 400, errorText: 'ERR boot/ctr missing' };
    }
    const last = state.replay.get(devId);
    if (last && last[0] === boot && ctr <= last[1]) {
      return { errorStatus: 409, errorText: 'ERR replay' };
    }
    return { token: [boot, ctr] };
  }

  if (cfg.require_sig) {
    return { errorStatus: 401, errorText: 'ERR signature required' };
  }
  if (!safeEqual(String(payload.key ?? ''), key)) {
    return { errorStatus: 401, errorText: 'ERR bad key' };
  }
  return { token: null };
}

const TS_RE = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) ([+\- ])(\d{2}):?(\d{2})$/;

export function parseDevTs(s: string): string | null {
  const m = TS_RE.exec((s || '').trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]) - 1;
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const min = Number(m[5]);
  const sec = Number(m[6]);
  const offHours = Number(m[8]);
  const offMins = Number(m[9]);

  const localMs = Date.UTC(year, month, day, hour, min, sec);
  if (Number.isNaN(localMs)) return null;
  const sign = m[7] === '-' ? -1 : 1;
  const offMs = sign * (offHours * 60 + offMins) * 60_000;
  const utcMs = localMs - offMs;
  const nowMs = Date.now();
  if (utcMs > nowMs + 86_400_000 || utcMs < nowMs - 400 * 86_400_000) {
    return null;
  }
  return new Date(utcMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function cleanNum(v: unknown, lo: number, hi: number): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  if (s === '' || s === 'na' || s === 'NA' || s === 'nan') return null;
  const f = Number(s);
  if (Number.isNaN(f) || f < lo || f > hi) {
    throw new Error('range');
  }
  return s;
}

async function ensureTelemetryTable(): Promise<boolean> {
  if (state.tableReady) return true;
  if (!process.env.DATABASE_URL) return false;
  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "TelemetryFeed" (
        "id" SERIAL PRIMARY KEY,
        "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        "device" TEXT NOT NULL DEFAULT 'TX-001',
        "tsk" TEXT,
        "payload" JSONB NOT NULL
      )
    `);
    state.tableReady = true;
    return true;
  } catch {
    return false;
  }
}

function toNumOr(val: string | null, fallback = 0): number {
  if (val === null) return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

export async function storeTelemetryEntry(entry: Omit<TelemetryEntry, 'entry_id'>): Promise<TelemetryEntry> {
  let entryId = state.nextId++;
  const savedEntry: TelemetryEntry = { ...entry, entry_id: entryId };

  if (await ensureTelemetryTable()) {
    try {
      const inserted = await prisma.$queryRawUnsafe<Array<{ id: number }>>(
        `INSERT INTO "TelemetryFeed" ("createdAt", "device", "tsk", "payload")
         VALUES ($1::timestamptz, $2, $3, $4::jsonb)
         RETURNING "id"`,
        entry.created_at,
        entry.device,
        entry.tsk ?? null,
        JSON.stringify(savedEntry)
      );
      if (inserted[0]?.id) {
        entryId = inserted[0].id;
        savedEntry.entry_id = entryId;
        await prisma.$executeRawUnsafe(
          `UPDATE "TelemetryFeed" SET "payload" = $1::jsonb WHERE "id" = $2`,
          JSON.stringify(savedEntry),
          entryId
        );
      }

      // Mirror summary telemetry into Prisma Reading table so /api/predict stays updated
      const v1 = toNumOr(entry.field2 ?? entry.field1);
      const v2 = toNumOr(entry.field4 ?? entry.field3, v1);
      const v3 = toNumOr(entry.field6 ?? entry.field5, v1);
      const curMatch = /\|I=([^,|]*),([^,|]*),([^,|]*)/.exec(entry.status || '');
      const i1 = curMatch && curMatch[1] !== 'na' ? Number(curMatch[1]) || 0 : 0;
      const i2 = curMatch && curMatch[2] !== 'na' ? Number(curMatch[2]) || 0 : 0;
      const i3 = curMatch && curMatch[3] !== 'na' ? Number(curMatch[3]) || 0 : 0;
      const temp = entry.temperature_c ?? 0;

      await prisma.reading.create({
        data: {
          timestamp: new Date(entry.created_at),
          voltage1: v1,
          voltage2: v2,
          voltage3: v3,
          current1: i1,
          current2: i2,
          current3: i3,
          temp,
          oilLevel: 80,
          quality: 95,
        },
      });
    } catch (err) {
      console.warn('[tx001] DB write fallback to memory:', err);
    }
  }

  state.feeds.push(savedEntry);
  if (savedEntry.tsk) state.seen.add(savedEntry.tsk);
  if (state.feeds.length > MAX_FEEDS) {
    state.feeds.splice(0, state.feeds.length - MAX_FEEDS);
  }
  return savedEntry;
}

export async function isDuplicateTsk(tsk: string): Promise<boolean> {
  if (state.seen.has(tsk)) return true;
  if (await ensureTelemetryTable()) {
    try {
      const rows = await prisma.$queryRawUnsafe<Array<{ id: number }>>(
        `SELECT "id" FROM "TelemetryFeed" WHERE "tsk" = $1 LIMIT 1`,
        tsk
      );
      if (rows.length > 0) {
        state.seen.add(tsk);
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

export function markDeviceSeen(devId: string, token: [number, number] | null | undefined): void {
  state.lastSeen.set(devId, Date.now() / 1000);
  if (token) {
    state.replay.set(devId, token);
  }
}

export async function getLocalFeeds(results = 300): Promise<TelemetryEntry[]> {
  const limit = Math.max(1, Math.min(results, MAX_FEEDS));

  if (await ensureTelemetryTable()) {
    try {
      const rows = await prisma.$queryRawUnsafe<Array<{ id: number; payload: TelemetryEntry }>>(
        `SELECT "id", "payload" FROM "TelemetryFeed" ORDER BY "id" DESC LIMIT $1`,
        limit
      );
      if (rows.length > 0) {
        return rows.reverse().map((r) => ({ ...r.payload, entry_id: r.id }));
      }
    } catch (err) {
      console.warn('[tx001] TelemetryFeed query failed:', err);
    }
  }

  if (state.feeds.length > 0) {
    return state.feeds.slice(-limit);
  }

  // Fallback: convert existing Prisma Reading rows into TX-001 feed objects
  if (process.env.DATABASE_URL) {
    try {
      const readings = await prisma.reading.findMany({
        orderBy: { timestamp: 'desc' },
        take: limit,
      });
      if (readings.length > 0) {
        return readings.reverse().map((r) => ({
          entry_id: r.id,
          created_at: r.timestamp.toISOString(),
          field1: r.voltage1.toFixed(1),
          field2: r.voltage1.toFixed(1),
          field3: (r.voltage2 || r.voltage1).toFixed(1),
          field4: (r.voltage2 || r.voltage1).toFixed(1),
          field5: (r.voltage3 || r.voltage1).toFixed(1),
          field6: (r.voltage3 || r.voltage1).toFixed(1),
          field7: '0',
          field8: '20',
          temperature_c: r.temp,
          status: `PWR|OK|I=${r.current1.toFixed(1)},${r.current2.toFixed(1)},${r.current3.toFixed(1)},0.0,0`,
          device: DEFAULT_ID,
        }));
      }
    } catch (err) {
      console.warn('[tx001] Reading fallback query failed:', err);
    }
  }

  return [];
}

export async function getLatestFeed(): Promise<TelemetryEntry | null> {
  const feeds = await getLocalFeeds(1);
  return feeds.length > 0 ? feeds[feeds.length - 1] : null;
}

export async function getHealthStatus() {
  const now = Date.now() / 1000;
  const ages: Record<string, number> = {};
  for (const [dev, ts] of state.lastSeen.entries()) {
    ages[dev] = Math.floor(now - ts);
  }
  let total = state.feeds.length;
  if (await ensureTelemetryTable()) {
    try {
      const res = await prisma.$queryRawUnsafe<Array<{ cnt: bigint | number }>>(
        `SELECT COUNT(*)::int AS cnt FROM "TelemetryFeed"`
      );
      if (res[0]) total = Number(res[0].cnt);
    } catch {
      // keep memory count
    }
  }
  return {
    status: 'ok',
    version: APP_VERSION,
    uptime_s: Math.floor((Date.now() - state.startedAt) / 1000),
    entries: total,
    seconds_since_last_update: ages,
  };
}

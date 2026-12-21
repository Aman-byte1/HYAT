export type ThemeMode = 'dark' | 'light' | 'field';

export interface TxConfig {
  simModule: string;
  simCarrier: string;
  simApn: string;
  firmware: string;
  ch: string;
  key: string;
  n: number;
  every: number;
  dead: number;
  min: number;
  over: number;
  sag: number;
  theme: ThemeMode;
  ratedKva: number;
}

export const DEFAULT_TX_CONFIG: TxConfig = {
  simModule: '',
  simCarrier: '',
  simApn: '',
  firmware: '5.9-field',
  ch: 'local-tx001',
  key: '',
  n: 300,
  every: 15,
  dead: 23,
  min: 184,
  over: 253,
  sag: 80,
  theme: 'dark',
  ratedKva: 315,
};

export type FeederState =
  | 'HEALTHY'
  | 'BLOWN'
  | 'HIGH RESISTANCE'
  | 'OUTAGE'
  | 'UNDERVOLTAGE'
  | 'OVERVOLTAGE'
  | 'SENSOR FAULT'
  | 'NO DATA';

export type StatusLevel = 'ok' | 'warn' | 'bad' | 'off';

export const STATE_META: Record<FeederState, [StatusLevel, string]> = {
  HEALTHY: ['ok', 'Nominal'],
  BLOWN: ['bad', 'Fuse Open / Blown'],
  'HIGH RESISTANCE': ['bad', 'High Resistance'],
  OUTAGE: ['bad', 'Bus Outage'],
  UNDERVOLTAGE: ['warn', 'Undervoltage'],
  OVERVOLTAGE: ['warn', 'Overvoltage'],
  'SENSOR FAULT': ['warn', 'Sensor Fault'],
  'NO DATA': ['off', 'No Data'],
};

export const FAULT_STATES = new Set<FeederState>([
  'BLOWN',
  'HIGH RESISTANCE',
  'OUTAGE',
  'UNDERVOLTAGE',
  'OVERVOLTAGE',
]);

export interface RawFeed {
  received_at?: string;
  entry_id?: number;
  created_at: string;
  field1?: string | number | null;
  field2?: string | number | null;
  field3?: string | number | null;
  field4?: string | number | null;
  field5?: string | number | null;
  field6?: string | number | null;
  field7?: string | number | null;
  field8?: string | number | null;
  field9?: string | number | null;
  field10?: string | number | null;
  field11?: string | number | null;
  field12?: string | number | null;
  status?: string;
  temperature_c?: number;
  temp_c?: number;
  temperature?: number;
  temp?: number;
  oil_temp?: number;
  pf?: number;
  freq?: number;
  hz?: number;
  vthd?: number;
  ithd?: number;
  kwh?: number;
  energy_kwh?: number;
  load_pct?: number;
  seq?: string;
}

export interface PointPower {
  kw: number;
  kva: number;
  kvar: number;
  pf: number;
}

export interface ParsedFeed {
  id: number;
  t: number;
  u: [number, number, number];
  d: [number, number, number];
  c: [number, number, number];
  n: number;
  al: number;
  hasI: boolean;
  code: string | number | null | undefined;
  csq: number;
  temp: number;
  pf: number;
  hz: number;
  vthd: number;
  ithd: number;
  kwh: number;
  loadPct: number;
  seq: string;
  s: [FeederState, FeederState, FeederState];
  pwr: PointPower;
}

export interface FaultEvent {
  fuse: string;
  type: FeederState;
  start: number;
  end: number | null;
}

export interface SagSwellEvent {
  phase: string;
  kind: 'SAG' | 'SWELL';
  start: number;
  end: number | null;
  ext: number;
}

export interface AnalysisSummary {
  points: ParsedFeed[];
  events: FaultEvent[];
  sagEvents: SagSwellEvent[];
  availability: number;
  totalKwh: number;
}

export const toNum = (x: unknown): number => {
  if (x === null || x === undefined || x === '') return Number.NaN;
  const n = Number.parseFloat(String(x));
  return Number.isNaN(n) ? Number.NaN : n;
};

export const fmtV = (x: number) => (Number.isNaN(x) ? '--' : x.toFixed(1));
export const fmtI = (x: number) => (Number.isNaN(x) ? '--' : x.toFixed(1));

export function fmtTime(ms: number): string {
  const d = new Date(ms);
  const p = (v: number) => String(v).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function fmtDateTime(ms: number): string {
  const d = new Date(ms);
  const p = (v: number) => String(v).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${fmtTime(ms)}`;
}

export function fmtDuration(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} m ${s % 60} s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h ${m % 60} m`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}

export function classifyFeeder(u: number, d: number, cfg: TxConfig): FeederState {
  const D = cfg.dead;
  if (Number.isNaN(u) || Number.isNaN(d)) return 'NO DATA';
  if (u <= D && d <= D) return 'OUTAGE';
  if (u > D && d <= D) return 'BLOWN';
  if (u <= D && d > D) return 'SENSOR FAULT';
  if (d > u * 1.1) return 'SENSOR FAULT';
  if (u >= cfg.min && d < (u * cfg.sag) / 100) return 'HIGH RESISTANCE';
  if (u > cfg.over || d > cfg.over) return 'OVERVOLTAGE';
  if (u < cfg.min) return 'UNDERVOLTAGE';
  return 'HEALTHY';
}

// A single voltage can be compared with limits but cannot establish fuse condition.
export function voltageLabel(d: number, cfg: TxConfig): [StatusLevel, string] {
  if (!Number.isFinite(d)) return ['off', 'No reading'];
  if (d <= cfg.dead) return ['bad', 'Below dead-bus threshold'];
  if (d < cfg.min) return ['warn', 'Low voltage'];
  if (d > cfg.over) return ['bad', 'High voltage'];
  return ['ok', 'Voltage in range'];
}

function parseI(s?: string) {
  const m = /\|I=([^,|]*),([^,|]*),([^,|]*),([^,|]*),(\d+)/.exec(s || '');
  if (!m) return null;
  const f = (x: string) => (x === 'na' ? Number.NaN : toNum(x));
  return { c: [f(m[1]), f(m[2]), f(m[3])] as [number, number, number], n: f(m[4]), al: +m[5] };
}

function parseExtra(s?: string) {
  const out: { pf?: number; hz?: number; vthd?: number; ithd?: number; seq?: string } = {};
  const mPf = /\bPF=([0-9.]+)/i.exec(s || '');
  if (mPf) out.pf = toNum(mPf[1]);
  const mHz = /\bHZ=([0-9.]+)/i.exec(s || '');
  if (mHz) out.hz = toNum(mHz[1]);
  const mVt = /\bVTHD=([0-9.]+)/i.exec(s || '');
  if (mVt) out.vthd = toNum(mVt[1]);
  const mIt = /\bITHD=([0-9.]+)/i.exec(s || '');
  if (mIt) out.ithd = toNum(mIt[1]);
  const mSeq = /\bSEQ=(ABC|ACB|RWB|RBW|NORMAL|REVERSE)/i.exec(s || '');
  if (mSeq) out.seq = mSeq[1].toUpperCase();
  return out;
}

export function calcPointPower(
  pt: Pick<ParsedFeed, 'u' | 'd' | 'c' | 'pf'>,
  deadThreshold: number
): PointPower {
  const validPairs = [0, 1, 2]
    .map((p) => ({
      v:
        !Number.isNaN(pt.d[p]) && pt.d[p] > deadThreshold
          ? pt.d[p]
          : !Number.isNaN(pt.u[p]) && pt.u[p] > deadThreshold
            ? pt.u[p]
            : Number.NaN,
      i: !Number.isNaN(pt.c[p]) ? pt.c[p] : Number.NaN,
    }))
    .filter((x) => !Number.isNaN(x.v) && !Number.isNaN(x.i));

  if (validPairs.length === 0) {
    return { kw: Number.NaN, kva: Number.NaN, kvar: Number.NaN, pf: Number.NaN };
  }
  const sKva = validPairs.reduce((acc, x) => acc + (x.v * x.i) / 1000, 0);
  const pf = !Number.isNaN(pt.pf) && pt.pf > 0 && pt.pf <= 1 ? pt.pf : 0.92;
  const pKw = sKva * pf;
  const qKvar = Math.sqrt(Math.max(0, sKva * sKva - pKw * pKw));
  return { kw: pKw, kva: sKva, kvar: qKvar, pf };
}

export function vImbPct(arr: number[], deadThreshold: number): number {
  const v = arr.filter((x) => !Number.isNaN(x) && x > deadThreshold);
  if (v.length < 2) return Number.NaN;
  const avg = v.reduce((a, b) => a + b, 0) / v.length;
  if (avg < 1) return 0;
  return Number(((Math.max(...v.map((x) => Math.abs(x - avg))) / avg) * 100).toFixed(2));
}

export function imbPct(c: number[]): number {
  const v = c.filter((x) => !Number.isNaN(x));
  if (v.length < 2) return Number.NaN;
  const avg = v.reduce((a, b) => a + b, 0) / v.length;
  if (avg < 0.3) return 0;
  const maxDev = Math.max(...v.map((x) => Math.abs(x - avg)));
  return Number(((maxDev / avg) * 100).toFixed(1));
}

export function medianIntervalMs(points: ParsedFeed[]): number {
  const d: number[] = [];
  for (let i = Math.max(1, points.length - 30); i < points.length; i++) {
    d.push(points[i].t - points[i - 1].t);
  }
  d.sort((a, b) => a - b);
  return d[d.length >> 1] || 20000;
}

export function ingestAndAnalyse(feeds: RawFeed[], cfg: TxConfig): AnalysisSummary {
  const points: ParsedFeed[] = feeds
    .map((f, idx) => {
      const I = parseI(f.status);
      const ex = parseExtra(f.status);
      const u: [number, number, number] = [toNum(f.field1), toNum(f.field3), toNum(f.field5)];
      const d: [number, number, number] = [toNum(f.field2), toNum(f.field4), toNum(f.field6)];
      const c: [number, number, number] = I ? I.c : [toNum(f.field9), toNum(f.field10), toNum(f.field11)];
      const pf = toNum(f.pf ?? ex.pf);
      const s: [FeederState, FeederState, FeederState] = [
        classifyFeeder(u[0], d[0], cfg),
        classifyFeeder(u[1], d[1], cfg),
        classifyFeeder(u[2], d[2], cfg),
      ];
      return {
        id: f.entry_id ?? idx + 1,
        t: Date.parse(f.created_at),
        u,
        d,
        c,
        n: I ? I.n : toNum(f.field12),
        al: I ? I.al : 0,
        hasI: Boolean(I),
        code: f.field7,
        csq: toNum(f.field8),
        temp: toNum(f.temperature_c ?? f.temp_c ?? f.temperature ?? f.temp ?? f.oil_temp),
        pf,
        hz: toNum(f.freq ?? f.hz ?? ex.hz),
        vthd: toNum(f.vthd ?? ex.vthd),
        ithd: toNum(f.ithd ?? ex.ithd),
        kwh: toNum(f.kwh ?? f.energy_kwh),
        loadPct: toNum(f.load_pct),
        seq: f.seq || ex.seq || '',
        s,
        pwr: calcPointPower({ u, d, c, pf }, cfg.dead),
      };
    })
    .filter((p) => !Number.isNaN(p.t))
    .sort((a, b) => a.t - b.t);

  const events: FaultEvent[] = [];
  const sagEvents: SagSwellEvent[] = [];
  const act: Array<FaultEvent | null> = [null, null, null];
  const sagAct: Array<SagSwellEvent | null> = [null, null, null];
  const gap = Math.max(5 * medianIntervalMs(points), 120000);
  let good = 0;
  let seen = 0;
  let accKwh = 0;
  let hasExplicitKwh = false;

  const sagLim = Math.min(cfg.min, 207);
  const swellLim = Math.max(cfg.over, 253);

  points.forEach((f, i) => {
    if (!Number.isNaN(f.kwh)) {
      accKwh = f.kwh;
      hasExplicitKwh = true;
    }

    f.s.forEach((st, p) => {
      const a = act[p];
      if (FAULT_STATES.has(st)) {
        if (!a) act[p] = { fuse: `F${p + 1}`, type: st, start: f.t, end: null };
      } else if (st === 'HEALTHY' && a) {
        a.end = f.t;
        events.push(a);
        act[p] = null;
      }
    });

    [0, 1, 2].forEach((p) => {
      const v = f.d[p];
      let kind: 'SAG' | 'SWELL' | null = null;
      if (!Number.isNaN(v) && v > cfg.dead) {
        if (v < sagLim) kind = 'SAG';
        else if (v > swellLim) kind = 'SWELL';
      }
      const curS = sagAct[p];
      if (kind) {
        if (!curS || curS.kind !== kind) {
          if (curS) {
            curS.end = f.t;
            sagEvents.push(curS);
          }
          sagAct[p] = { phase: `L${p + 1}`, kind, start: f.t, end: null, ext: v };
        } else {
          curS.ext = kind === 'SAG' ? Math.min(curS.ext, v) : Math.max(curS.ext, v);
        }
      } else if (curS) {
        curS.end = f.t;
        sagEvents.push(curS);
        sagAct[p] = null;
      }
    });

    const nx = points[i + 1];
    if (nx && nx.t - f.t <= gap) {
      const dtHours = (nx.t - f.t) / 3600000;
      if (!hasExplicitKwh && !Number.isNaN(f.pwr.kw)) accKwh += f.pwr.kw * dtHours;
      if (f.s.every((st) => st === 'HEALTHY')) {
        seen += nx.t - f.t;
        good += nx.t - f.t;
      } else if (f.s.some((st) => FAULT_STATES.has(st))) {
        seen += nx.t - f.t;
      }
    }
  });

  act.forEach((a) => a && events.push(a));
  events.sort((a, b) => a.start - b.start);

  sagAct.forEach((a) => a && sagEvents.push(a));
  sagEvents.sort((a, b) => a.start - b.start);

  return {
    points,
    events,
    sagEvents,
    availability: seen ? (good / seen) * 100 : Number.NaN,
    totalKwh: accKwh,
  };
}

export function generateDemoFeeds(fault: boolean): RawFeed[] {
  const rand = (a: number, b: number) => a + Math.random() * (b - a);
  const fs: RawFeed[] = [];
  const now = Date.now();
  for (let i = 0; i < 300; i++) {
    const u = [0, 1, 2].map(() => rand(228, 234));
    const d = u.map((x) => x - rand(0.2, 0.9));
    const cur = [rand(18, 28), rand(18, 28), rand(18, 28)];
    let neu = rand(0.8, 3.2);
    if (i > 60 && i < 95) {
      d[2] = u[2] * rand(0.62, 0.7);
      cur[2] = rand(4, 8);
    }
    if (i > 110 && i < 122) {
      d[0] = rand(165, 176);
    }
    if (i > 135 && i < 145) {
      d[2] = rand(256, 264);
    }
    if (i > 150 && i < 185) {
      d[1] = rand(0, 2);
      cur[1] = rand(0, 0.8);
    }
    if (fault && i >= 268) {
      d[0] = rand(0, 2);
      cur[0] = rand(0, 0.5);
    }
    if (i > 200 && i < 240) {
      cur[0] = rand(32, 38);
      neu = rand(9, 14);
    }
    const alarmMask = (cur[0] > 30 ? 1 : 0) | (neu > 15 ? 8 : 0);
    fs.push({
      entry_id: i + 1,
      created_at: new Date(now - (299 - i) * 20000).toISOString(),
      field1: u[0],
      field2: d[0],
      field3: u[1],
      field4: d[1],
      field5: u[2],
      field6: d[2],
      field7: 0,
      field8: Math.round(rand(17, 22)),
      temperature_c: rand(52, 66),
      pf: 0.93,
      hz: 50.02,
      vthd: 2.4,
      ithd: 6.8,
      seq: 'ABC',
      status: `PWR|OK|PF=0.93|HZ=50.02|VTHD=2.4|ITHD=6.8|SEQ=ABC|I=${cur.map((x) => x.toFixed(1)).join(',')},${neu.toFixed(1)},${alarmMask}`,
    });
  }
  return fs;
}

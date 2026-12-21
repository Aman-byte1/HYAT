'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Image from 'next/image';
import { useRouter } from 'next/navigation';
import {
  CartesianGrid,
  Line,
  LineChart,
  ReferenceArea,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
  Legend,
} from 'recharts';
import { logout } from '@/lib/auth';
import {
  calcPointPower,
  DEFAULT_TX_CONFIG,
  voltageLabel,
  type StatusLevel,
  FeederState,
  fmtDateTime,
  fmtDuration,
  fmtI,
  fmtTime,
  fmtV,
  generateDemoFeeds,
  imbPct,
  ingestAndAnalyse,
  medianIntervalMs,
  RawFeed,
  STATE_META,
  ThemeMode,
  TxConfig,
  vImbPct,
} from '@/lib/tx001';

interface PredictionData {
  ready: boolean;
  health?: {
    current: number;
    predicted: number;
    direction: string;
  };
  ml?: {
    active: boolean;
    prediction?: number;
    confidence?: number;
    failureProbability?: number;
    riskLabel?: string;
    model?: string;
  };
}

function FuseSvg({ state }: { state: FeederState }) {
  return (
    <svg
      viewBox="0 0 84 34"
      width="84"
      height="34"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="8" y="3" width="68" height="28" rx="3" fill="var(--panel)" />
      {state === 'BLOWN' ? (
        <path d="M8 17H32M52 17H76M40 7l-5 11h10l-5 11" />
      ) : (
        <path d="M8 17H76" strokeWidth={state === 'HIGH RESISTANCE' ? 5 : 2} />
      )}
    </svg>
  );
}

function downloadCsv(name: string, txt: string) {
  const blob = new Blob(['\ufeff' + txt], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${name}_${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export default function Dashboard() {
  const router = useRouter();
  const dlgRef = useRef<HTMLDialogElement | null>(null);
  const busyRef = useRef(false);

  const [cfg, setCfg] = useState<TxConfig>(DEFAULT_TX_CONFIG);
  const [draftCfg, setDraftCfg] = useState<TxConfig>(DEFAULT_TX_CONFIG);
  const [hydrated, setHydrated] = useState(false);

  const [rawFeeds, setRawFeeds] = useState<RawFeed[]>([]);
  const [demoMode, setDemoMode] = useState(false);
  const [bannerMsg, setBannerMsg] = useState('');
  const [prediction, setPrediction] = useState<PredictionData | null>(null);

  const [showUp, setShowUp] = useState(true);
  const [showNeu, setShowNeu] = useState(true);
  const [showImb, setShowImb] = useState(true);
  const [rangeV, setRangeV] = useState<number>(0);
  const [rangeI, setRangeI] = useState<number>(0);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  // Load saved config on mount
  useEffect(() => {
    let next = { ...DEFAULT_TX_CONFIG };
    try {
      const saved = localStorage.getItem('tx001_cfg');
      if (saved) {
        next = { ...next, ...JSON.parse(saved) };
      }
      if (!next.ch) {
        next.ch = localStorage.getItem('ts_channel_id') || 'local-tx001';
        next.key = localStorage.getItem('ts_read_key') || '';
      }
    } catch {
      // ignore
    }
    setCfg(next);
    setDraftCfg(next);
    document.documentElement.dataset.theme = next.theme || 'dark';
    setHydrated(true);
  }, []);

  const persistCfg = useCallback((next: TxConfig) => {
    setCfg(next);
    document.documentElement.dataset.theme = next.theme;
    try {
      localStorage.setItem('tx001_cfg', JSON.stringify(next));
    } catch {
      // ignore
    }
  }, []);

  const loadTelemetry = useCallback(
    async (activeCfg: TxConfig, isDemo: boolean) => {
      if (isDemo || busyRef.current || !activeCfg.ch) return;
      busyRef.current = true;
      const ac = new AbortController();
      const timeoutId = setTimeout(() => ac.abort(), 15000);

      try {
        const url =
          `/api/feeds?results=${activeCfg.n}` +
          (activeCfg.ch ? `&ch=${encodeURIComponent(activeCfg.ch)}` : '') +
          (activeCfg.key ? `&api_key=${encodeURIComponent(activeCfg.key)}` : '');

        const res = await fetch(url, { signal: ac.signal, cache: 'no-store' });
        if (!res.ok) {
          throw new Error(
            res.status === 400 || res.status === 404
              ? `Telemetry rejected source ID or key (HTTP ${res.status}).`
              : `Server returned HTTP ${res.status}. Retrying automatically.`
          );
        }
        const json = await res.json();
        if (!json.feeds || !json.feeds.length) {
          setRawFeeds([]);
          setBannerMsg('No telemetry records returned yet. Send data to /api/update or launch a simulation preview in Configuration.');
        } else {
          setRawFeeds(json.feeds);
          setBannerMsg('');
        }

        // Also fetch ML Health Forecast
        try {
          const predRes = await fetch('/api/predict', { cache: 'no-store' });
          if (predRes.ok) {
            setPrediction(await predRes.json());
          }
        } catch {
          // non-blocking
        }
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') {
          setBannerMsg('Request timed out after 15 s. Retrying.');
        } else if (err instanceof TypeError) {
          setBannerMsg('Network unreachable. Displaying last cached telemetry.');
        } else {
          setBannerMsg(err instanceof Error ? err.message : 'Telemetry error.');
        }
      } finally {
        clearTimeout(timeoutId);
        busyRef.current = false;
      }
    },
    []
  );

  // Initial load & interval polling
  useEffect(() => {
    if (!hydrated) return;
    if (!demoMode) {
      loadTelemetry(cfg, false);
    }
    const timer = setInterval(() => {
      if (!document.hidden && !demoMode) {
        loadTelemetry(cfg, false);
      }
    }, Math.max(5, cfg.every) * 1000);

    const onVis = () => {
      if (!document.hidden && !demoMode) {
        loadTelemetry(cfg, false);
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [hydrated, cfg, demoMode, loadTelemetry]);

  // 1-second live timer tick
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  // Analyse all feeds
  const analysis = useMemo(() => ingestAndAnalyse(rawFeeds, cfg), [rawFeeds, cfg]);
  const points = analysis.points;
  const latest = points.length > 0 ? points[points.length - 1] : null;
  const lastUpload = rawFeeds[rawFeeds.length - 1];
  const receivedAt = lastUpload?.received_at ? Date.parse(lastUpload.received_at) : NaN;
  const events = analysis.events;
  const sagEvents = analysis.sagEvents;
  const openEvents = useMemo(() => events.filter((e) => !e.end), [events]);

  // Update document title when active fault exists
  useEffect(() => {
    document.title = `${openEvents.length > 0 ? '⚠ ' : ''}TX-001 Industrial Power Monitor`;
  }, [openEvents.length]);

  const linkStatus = useMemo((): ['ok' | 'warn' | 'bad' | 'off', string] => {
    if (points.length === 0) return ['off', 'No telemetry'];
    if (demoMode) return ['off', 'Simulation / Demo'];
    const age = nowMs - (Number.isFinite(receivedAt) ? receivedAt : points[points.length - 1].t);
    if (age < -60000) return ['warn', 'Check device clock'];
    const med = Math.min(60000, medianIntervalMs(points));
    if (age <= 2 * med + 15000) return ['ok', `Online • ${fmtDuration(age / 1000)} ago`];
    if (age <= 5 * med + 30000) return ['warn', `Delayed • ${fmtDuration(age / 1000)} ago`];
    return ['bad', `Link Lost • ${fmtDuration(age / 1000)} ago`];
  }, [points, demoMode, nowMs, receivedAt]);

  const heroMeta = useMemo(() => {
    if (!latest) {
      return {
        top: 'off' as const,
        title: cfg.ch ? 'Awaiting Telemetry' : 'No telemetry source configured',
        sub: cfg.ch
          ? 'Waiting for feeder telemetry or open Configuration to launch a simulation preview.'
          : 'Open Configuration to set a channel ID or launch a simulation preview.',
      };
    }
    if (latest.u.every(Number.isNaN) && latest.d.some(Number.isFinite)) {
      const levels = latest.d.map(d => voltageLabel(d, cfg)[0]);
      const top: StatusLevel = levels.includes('bad') ? 'bad' : levels.every(l => l === 'ok') ? 'ok' : 'warn';
      return { top, title: 'Downstream voltage only',
        sub: 'Upstream voltage is unavailable. Fuse condition and voltage drop cannot be determined.' };
    }
    const levels = latest.s.map((st) => STATE_META[st][0]);
    const top = levels.includes('bad')
      ? ('bad' as const)
      : levels.includes('warn')
        ? ('warn' as const)
        : levels.every((x) => x === 'off')
          ? ('off' as const)
          : ('ok' as const);

    const hits = latest.s
      .map((st, idx) => ({ st, idx }))
      .filter((x) => STATE_META[x.st][0] === 'bad' || STATE_META[x.st][0] === 'warn');
    const title =
      hits.length > 0
        ? hits.map((x) => `F${x.idx + 1}: ${STATE_META[x.st][1]}`).join(' • ')
        : levels.includes('off')
          ? 'Incomplete feeder measurements'
        : top === 'ok'
          ? 'All three feeders nominal'
          : 'Feeder voltage telemetry unavailable';

    const since = openEvents.length > 0 ? Math.min(...openEvents.map((e) => e.start)) : 0;
    const sub = since
      ? `Active since ${fmtTime(since)} (${fmtDuration((nowMs - since) / 1000)} elapsed)`
      : levels.includes('off') ? 'Only phases with both voltages can be assessed.'
      : 'Downstream voltage tracks upstream bus across all phases.';
    return { top: top === 'ok' && levels.includes('off') ? 'warn' : top, title, sub };
  }, [latest, cfg, openEvents, nowMs]);

  // Thermal & loading screening
  const thermalInfo = useMemo(() => {
    const validTemp = points.filter((f) => !Number.isNaN(f.temp) && f.temp >= -40 && f.temp <= 200);
    const temp = validTemp.length > 0 ? validTemp[validTemp.length - 1].temp : Number.NaN;
    let peakItem: (typeof validTemp)[number] | null = null;
    for (const item of validTemp) {
      if (!peakItem || item.temp >= peakItem.temp) peakItem = item;
    }

    const pwr = latest ? latest.pwr : calcPointPower({ u: [Number.NaN, Number.NaN, Number.NaN], d: [Number.NaN, Number.NaN, Number.NaN], c: [Number.NaN, Number.NaN, Number.NaN], pf: Number.NaN }, cfg.dead);
    const rated = Math.max(1, Number(cfg.ratedKva) || 315);
    const loadPct =
      latest && !Number.isNaN(latest.loadPct)
        ? latest.loadPct
        : !Number.isNaN(pwr.kva)
          ? (pwr.kva / rated) * 100
          : Number.NaN;
    const im = latest ? imbPct(latest.c) : Number.NaN;

    const issues: string[] = [];
    if (Number.isNaN(pwr.kva)) issues.push('apparent load unavailable');
    if (Number.isNaN(temp)) issues.push('thermal sensor unavailable');
    if (!Number.isNaN(loadPct)) {
      if (loadPct >= 120) issues.push('overload ≥120%');
      else if (loadPct >= 100) issues.push('full load ≥100%');
      else if (loadPct >= 80) issues.push('high load ≥80%');
    }
    if (!Number.isNaN(im)) {
      if (im >= 30) issues.push('severe current unbalance');
      else if (im >= 15) issues.push('current unbalance');
    }
    if (!Number.isNaN(temp)) {
      if (temp >= 85) issues.push('temp ≥85°C');
      else if (temp >= 70) issues.push('temp ≥70°C');
      else if (temp >= 58) issues.push('temp ≥58°C');
    }

    let status = 'NORMAL';
    if ((!Number.isNaN(temp) && temp >= 85) || (!Number.isNaN(loadPct) && loadPct >= 120) || (!Number.isNaN(im) && im >= 30)) {
      status = 'CRITICAL';
    } else if ((!Number.isNaN(temp) && temp >= 70) || (!Number.isNaN(loadPct) && loadPct >= 100) || (!Number.isNaN(im) && im >= 15)) {
      status = 'ELEVATED';
    } else if ((!Number.isNaN(temp) && temp >= 58) || (!Number.isNaN(loadPct) && loadPct >= 80)) {
      status = 'CAUTION';
    }
    if (Number.isNaN(pwr.kva) && Number.isNaN(temp)) {
      status = 'INCOMPLETE DATA';
    }

    const tempCond = Number.isNaN(temp)
      ? 'No temperature telemetry received'
      : temp >= 85
        ? 'CRITICAL thermal limit'
        : temp >= 70
          ? 'HIGH temperature'
          : temp >= 58
            ? 'ELEVATED temperature'
            : 'Within nominal thermal range';

    return {
      validTemp,
      temp,
      peakItem,
      tempCond,
      pwr,
      rated,
      loadPct,
      status,
      reason: issues.length > 0 ? issues.join(' • ') : 'All monitored thermal and loading parameters within threshold',
    };
  }, [points, latest, cfg.dead, cfg.ratedKva]);

  // Chart datasets
  const tempChartData = useMemo(
    () =>
      thermalInfo.validTemp.map((f) => ({
        t: f.t,
        label: fmtTime(f.t).slice(0, 5),
        fullTime: fmtDateTime(f.t),
        temp: Number(f.temp.toFixed(1)),
      })),
    [thermalInfo.validTemp]
  );

  const voltageChartData = useMemo(() => {
    if (points.length === 0) return [];
    const cut = rangeV ? points[points.length - 1].t - rangeV * 3600e3 : 0;
    return points
      .filter((f) => f.t >= cut)
      .map((f) => ({
        t: f.t,
        label: fmtTime(f.t).slice(0, 5),
        fullTime: fmtDateTime(f.t),
        d1: Number.isNaN(f.d[0]) ? null : f.d[0],
        d2: Number.isNaN(f.d[1]) ? null : f.d[1],
        d3: Number.isNaN(f.d[2]) ? null : f.d[2],
        u1: Number.isNaN(f.u[0]) ? null : f.u[0],
        u2: Number.isNaN(f.u[1]) ? null : f.u[1],
        u3: Number.isNaN(f.u[2]) ? null : f.u[2],
      }));
  }, [points, rangeV]);

  const currentChartData = useMemo(() => {
    if (points.length === 0) return [];
    const cut = rangeI ? points[points.length - 1].t - rangeI * 3600e3 : 0;
    return points
      .filter((f) => f.t >= cut)
      .map((f) => {
        const im = imbPct(f.c);
        return {
          t: f.t,
          label: fmtTime(f.t).slice(0, 5),
          fullTime: fmtDateTime(f.t),
          c1: Number.isNaN(f.c[0]) ? null : f.c[0],
          c2: Number.isNaN(f.c[1]) ? null : f.c[1],
          c3: Number.isNaN(f.c[2]) ? null : f.c[2],
          n: Number.isNaN(f.n) ? null : f.n,
          imb: Number.isNaN(im) ? null : im,
        };
      });
  }, [points, rangeI]);

  // Actions
  const cycleTheme = () => {
    const order: ThemeMode[] = ['dark', 'light', 'field'];
    const nextTheme = order[(order.indexOf(cfg.theme) + 1) % order.length];
    persistCfg({ ...cfg, theme: nextTheme });
  };

  const relayUrl = 'http://hyat-relay.geaman73.workers.dev/api/update';
  const simNotes = [
    'HYAT TX-001',
    'SIM module: ' + draftCfg.simModule,
    'Carrier: ' + draftCfg.simCarrier,
    'APN: ' + draftCfg.simApn,
    'Firmware: ' + draftCfg.firmware,
    'HTTP endpoint: ' + relayUrl,
  ].join('\n');

  const openConfig = () => {
    setDraftCfg({ ...cfg });
    dlgRef.current?.showModal();
  };

  const saveConfig = (e: React.FormEvent) => {
    e.preventDefault();
    setDemoMode(false);
    persistCfg(draftCfg);
    dlgRef.current?.close();
    setRawFeeds([]);
    loadTelemetry(draftCfg, false);
  };

  const launchDemo = (fault: boolean) => {
    dlgRef.current?.close();
    setDemoMode(true);
    setRawFeeds(generateDemoFeeds(fault));
    setBannerMsg('Simulation telemetry active. Open Configuration and save a live channel to switch back.');
  };

  const handleExportFaults = () => {
    if (events.length === 0) {
      setBannerMsg('No fault events available to export.');
      return;
    }
    const header = 'Event_ID,Feeder,Condition,Occurred_At,Restored_At,Duration_Seconds,Status\n';
    const rows = events
      .map(
        (e, i) =>
          `${i + 1},${e.fuse},${e.type},${new Date(e.start).toISOString()},${e.end ? new Date(e.end).toISOString() : ''},${Math.round(((e.end || Date.now()) - e.start) / 1000)},${e.end ? 'CLEARED' : 'ACTIVE'}`
      )
      .join('\n');
    downloadCsv('TX001_Fault_Log', header + rows);
  };

  const handleExportRaw = () => {
    if (points.length === 0) {
      setBannerMsg('No telemetry samples available to export.');
      return;
    }
    const header =
      'Entry_ID,Timestamp,L1_Up_V,L1_Down_V,L2_Up_V,L2_Down_V,L3_Up_V,L3_Down_V,L1_I_A,L2_I_A,L3_I_A,Neutral_I_A,kW,kVA,kVAR,PF,Hz,Temp_C\n';
    const rows = points
      .map((f) => {
        const p = f.pwr;
        return `${f.id},${new Date(f.t).toISOString()},${f.u[0]},${f.d[0]},${f.u[1]},${f.d[1]},${f.u[2]},${f.d[2]},${Number.isNaN(f.c[0]) ? '' : f.c[0]},${Number.isNaN(f.c[1]) ? '' : f.c[1]},${Number.isNaN(f.c[2]) ? '' : f.c[2]},${Number.isNaN(f.n) ? '' : f.n},${Number.isNaN(p.kw) ? '' : p.kw.toFixed(2)},${Number.isNaN(p.kva) ? '' : p.kva.toFixed(2)},${Number.isNaN(p.kvar) ? '' : p.kvar.toFixed(2)},${Number.isNaN(p.pf) ? '' : p.pf.toFixed(2)},${Number.isNaN(f.hz) ? 50 : f.hz},${Number.isNaN(f.temp) ? '' : f.temp}`;
      })
      .join('\n');
    downloadCsv('TX001_Power_Telemetry', header + rows);
  };

  const handleLogout = async () => {
    await logout();
    router.push('/login');
    router.refresh();
  };

  // Derived KPI strings
  const pwr = latest?.pwr;
  const rated = Math.max(1, Number(cfg.ratedKva) || 315);
  const kpiLoadPct =
    latest && !Number.isNaN(latest.loadPct)
      ? latest.loadPct
      : pwr && !Number.isNaN(pwr.kva)
        ? (pwr.kva / rated) * 100
        : Number.NaN;
  const vImb = latest ? vImbPct(latest.d.some((x) => !Number.isNaN(x) && x > cfg.dead) ? latest.d : latest.u, cfg.dead) : Number.NaN;
  const seqLabel = latest?.seq || '--';
  const clearedEvents = events.filter((e) => e.end);
  const mttrSec = clearedEvents.length
    ? clearedEvents.reduce((acc, e) => acc + ((e.end ?? e.start) - e.start), 0) / clearedEvents.length / 1000
    : Number.NaN;
  const cImb = latest ? imbPct(latest.c) : Number.NaN;
  const csqOk = latest && latest.csq >= 0 && latest.csq <= 31;
  const csqText = csqOk
    ? `${-113 + 2 * latest.csq} dBm (${latest.csq < 10 ? 'poor' : latest.csq < 15 ? 'marginal' : latest.csq < 20 ? 'fair' : 'strong'})`
    : '0 to 31 RSSI index';

  return (
    <div id="app" className="wrap">
      {/* Header Bar */}
      <header className="bar">
        <div className="bar-brand">
          <Image src="/icons/icon-192.png" alt="ETHIO-CIRCUIT" width={48} height={48} unoptimized />
          <div>
            <h1>TX-001 · Commercial &amp; Industrial Power Monitor</h1>
            <div className="brand-sub">Three-phase feeder protection · Power quality · Energy telemetry</div>
          </div>
        </div>
        <div className="tools">
          <span id="link" className={`pill s-${linkStatus[0]}`}>
            <i className="dot" />
            <span>{linkStatus[1]}</span>
          </span>
          <button className="btn" type="button" onClick={() => loadTelemetry(cfg, demoMode)}>
            ↻ Refresh
          </button>
          <button className="btn" type="button" onClick={cycleTheme}>
            🎨 Theme
          </button>
          <button className="btn" id="bCfg" type="button" onClick={openConfig}>
            ⚙ Configuration
          </button>
          <button className="btn" type="button" onClick={handleExportFaults}>
            📋 Export Faults
          </button>
          <button className="btn" type="button" onClick={handleExportRaw}>
            📊 Export Data
          </button>
          <button className="btn" type="button" onClick={handleLogout}>
            🚪 Sign Out
          </button>
        </div>
      </header>

      {/* Error / Simulation Banner */}
      {bannerMsg && (
        <div id="err" className="err" role="alert">
          <span>{bannerMsg}</span>
          {!demoMode && points.length === 0 && (
            <button
              type="button"
              className="btn"
              style={{ marginLeft: 'auto', padding: '4px 10px', fontSize: 12 }}
              onClick={() => launchDemo(false)}
            >
              ▶ Preview Demo
            </button>
          )}
        </div>
      )}

      {/* Hero Status & Feeder Lanes */}
      <section className={`hero s-${heroMeta.top}`} id="hero" aria-live="polite">
        <div className="hh">
          <i className="dot" />
          <div>
            <h2>{heroMeta.title}</h2>
            <p className="mut">{heroMeta.sub}</p>
            {latest && !demoMode && (
              <p className="mut">
                Reading {fmtDateTime(latest.t)}
                {Number.isFinite(receivedAt) && ` · Last upload #${lastUpload.entry_id} received ${fmtDateTime(receivedAt)}`}
              </p>
            )}
          </div>
        </div>

        {latest && (
          <>
            <div>
              {[0, 1, 2].map((p) => {
                const st = latest.s[p];
                const u = latest.u[p];
                const d = latest.d[p];
                const [k, label] = Number.isNaN(u) ? voltageLabel(d, cfg) : STATE_META[st];
                const cur = latest.c[p];
                const isDead = (x: number) => Number.isNaN(x) || x <= cfg.dead;
                const overload = (latest.al & (1 << p)) !== 0;

                return (
                  <div key={p} className={`lane s-${k}`}>
                    <div className="id">
                      <span className="ph" style={{ background: `var(--p${p + 1})` }} />
                      <b className="num">L{p + 1}</b>
                      <span className="mut">Feeder F{p + 1}</span>
                    </div>
                    <div className="node">
                      <span className="mut">Upstream Bus</span>
                      <b className={`num ${isDead(u) ? 'mut' : ''}`}>{fmtV(u)} V</b>
                    </div>
                    <div className="link">
                      <i className={`w ${isDead(u) ? 'dead' : ''}`} />
                      {st === 'NO DATA' ? <span title="Fuse condition unknown">?</span> : <FuseSvg state={st} />}
                      <i className={`w ${isDead(d) ? 'dead' : ''}`} />
                    </div>
                    <div className="node">
                      <span className="mut">Downstream</span>
                      <b className={`num ${isDead(d) ? 'mut' : ''}`}>{fmtV(d)} V</b>
                    </div>
                    <div className="node">
                      <span className="mut">{overload ? 'Overload' : 'Phase Current'}</span>
                      <b className="num" style={overload ? { color: 'var(--warn)' } : undefined}>
                        {fmtI(cur)} A
                      </b>
                    </div>
                    <div className="verdict">
                      <span className="chip">{label}</span>
                      {!Number.isNaN(u + d) && (
                        <span className="mut" style={{ fontSize: 12 }}>
                          ΔV {(u - d).toFixed(1)} V
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="neutral-card">
              <div className="mut" style={{ minWidth: 110 }}>
                Neutral Bus (N)
              </div>
              <div>
                <span className="mut" style={{ fontSize: 12, textTransform: 'uppercase', letterSpacing: '.03em' }}>
                  Neutral Current
                </span>
                <div className="nval num">{Number.isNaN(latest.n) ? '--' : latest.n.toFixed(1)} A</div>
              </div>
              <div className="mut" style={{ marginLeft: 'auto', fontSize: 13 }}>
                {Number.isNaN(latest.n)
                  ? 'No neutral reading'
                  : (latest.hasI ? (latest.al & 8) !== 0 : latest.n > 15)
                    ? 'Elevated neutral current — inspect phase unbalance'
                    : 'Neutral current within nominal bounds'}
              </div>
            </div>
          </>
        )}
      </section>

      {/* 13-Card Commercial & Industrial KPI Grid */}
      <section className="kpis" aria-label="Commercial and industrial electrical metrics">
        <div className="k">
          <div className="mut">Active Power (P)</div>
          <b className="num big">{pwr && !Number.isNaN(pwr.kw) ? `${pwr.kw.toFixed(2)} kW` : '--'}</b>
          <div className="sub">kW (3-phase real load)</div>
        </div>
        <div className="k">
          <div className="mut">Apparent Power (S)</div>
          <b className="num big">{pwr && !Number.isNaN(pwr.kva) ? `${pwr.kva.toFixed(2)} kVA` : '--'}</b>
          <div className="sub">
            {Number.isNaN(kpiLoadPct) ? 'Load: --% of rated' : `Load: ${kpiLoadPct.toFixed(1)}% of ${rated} kVA`}
          </div>
        </div>
        <div className="k">
          <div className="mut">Reactive Power (Q)</div>
          <b className="num big">{pwr && !Number.isNaN(pwr.kvar) ? `${pwr.kvar.toFixed(2)} kVAR` : '--'}</b>
          <div className="sub">kVAR (reactive demand)</div>
        </div>
        <div className="k">
          <div className="mut">Power Factor (PF)</div>
          <b className="num big">{pwr && !Number.isNaN(pwr.pf) ? pwr.pf.toFixed(2) : '--'}</b>
          <div className="sub">{latest && !Number.isNaN(latest.pf) ? 'Measured PF telemetry' : 'Nominal PF (0.92 default)'}</div>
        </div>
        <div className="k">
          <div className="mut">System Frequency</div>
          <b className="num big">{latest && Number.isFinite(latest.hz) ? `${latest.hz.toFixed(2)} Hz` : '--'}</b>
          <div className="sub">Measured frequency</div>
        </div>
        <div className="k">
          <div className="mut">Voltage Imbalance</div>
          <b className="num big">{Number.isNaN(vImb) ? '--' : `${vImb.toFixed(2)}%`}</b>
          <div className="sub">% (phase-to-phase/line)</div>
        </div>
        <div className="k">
          <div className="mut">Phase Sequence</div>
          <b className="num big">{seqLabel}</b>
          <div className="sub">Rotation order</div>
        </div>
        <div className="k">
          <div className="mut">Current Imbalance</div>
          <b className="num big">{Number.isNaN(cImb) ? '--' : `${cImb}%`}</b>
          <div className="sub">% (max dev / avg)</div>
        </div>
        <div className="k">
          <div className="mut" title="Healthy time divided by observed time.">
            Service Availability
          </div>
          <b className="num big">{Number.isNaN(analysis.availability) ? '--' : `${analysis.availability.toFixed(1)}%`}</b>
          <div className="sub">Healthy interval ratio</div>
        </div>
        <div className="k">
          <div className="mut">Fault Events</div>
          <b className="num big">{latest ? events.length : '--'}</b>
          <div className="sub">{latest ? `${openEvents.length} active` : 'Awaiting samples'}</div>
        </div>
        <div className="k">
          <div className="mut">Mean Time to Restore</div>
          <b className="num big">{Number.isNaN(mttrSec) ? '--' : fmtDuration(mttrSec)}</b>
          <div className="sub">Cleared events average</div>
        </div>
        <div className="k">
          <div className="mut">L1 / L2 / L3 Current</div>
          <b className="num big">
            {latest ? `${fmtI(latest.c[0])} / ${fmtI(latest.c[1])} / ${fmtI(latest.c[2])} A` : '--'}
          </b>
          <div className="sub">Neutral (N): {latest ? `${fmtI(latest.n)} A` : '-- A'}</div>
        </div>
        <div className="k">
          <div className="mut">Modem Signal (CSQ)</div>
          <b className="num big">{csqOk ? `${latest.csq} / 31` : '--'}</b>
          <div className="sub">{csqText}</div>
        </div>
      </section>

      {/* Transformer Thermal & Loading */}
      <section className="panel">
        <div className="ph2">
          <h3>🌡 Transformer Thermal &amp; Loading</h3>
          <span className="mut">Live sensor telemetry &amp; capacity screening</span>
        </div>
        <div className="health-grid">
          <div className="health-stat">
            <span className="mut">Core / Oil Temperature</span>
            <span className="value num">{Number.isNaN(thermalInfo.temp) ? 'NO DATA' : `${thermalInfo.temp.toFixed(1)} °C`}</span>
            <div className="mut" style={{ fontSize: 12, textTransform: 'none' }}>
              {thermalInfo.tempCond}
            </div>
          </div>
          <div className="health-stat">
            <span className="mut">Peak Recorded Temperature</span>
            <span className="value num">
              {thermalInfo.peakItem ? `${thermalInfo.peakItem.temp.toFixed(1)} °C` : '--'}
            </span>
            <div className="mut" style={{ fontSize: 12, textTransform: 'none' }}>
              {thermalInfo.peakItem ? `Recorded at: ${fmtDateTime(thermalInfo.peakItem.t)}` : 'Recorded at: --'}
            </div>
          </div>
          <div className="health-stat">
            <span className="mut">Rated Capacity (kVA)</span>
            <br />
            <input
              type="number"
              min={1}
              max={100000}
              step={1}
              value={cfg.ratedKva}
              aria-label="Rated transformer capacity in kVA"
              onChange={(e) => {
                const v = Number(e.target.value);
                if (v > 0 && v <= 100000) {
                  persistCfg({ ...cfg, ratedKva: v });
                }
              }}
            />
            <div className="mut" style={{ fontSize: 12, textTransform: 'none' }}>
              Nameplate rating (default 315 kVA)
            </div>
          </div>
          <div className="health-stat">
            <span className="mut">Capacity Utilization</span>
            <span className="value num">
              {Number.isNaN(thermalInfo.loadPct) ? '-- %' : `${thermalInfo.loadPct.toFixed(1)} %`}
            </span>
            <div className="mut" style={{ fontSize: 12, textTransform: 'none' }}>
              {Number.isNaN(thermalInfo.pwr.kva)
                ? 'Awaiting voltage/current telemetry'
                : `${thermalInfo.pwr.kva.toFixed(1)} kVA of ${thermalInfo.rated} kVA rated`}
            </div>
          </div>
          <div className="health-stat">
            <span className="mut">Condition Assessment</span>
            <span className="value">{thermalInfo.status}</span>
            <div className="mut" style={{ fontSize: 12, textTransform: 'none' }}>
              {thermalInfo.reason}
            </div>
          </div>
        </div>

        <div className="cv" style={{ height: 240, marginTop: 14 }}>
          {tempChartData.length > 0 ? (
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={tempChartData}>
                <CartesianGrid stroke="var(--line)" strokeDasharray="3 3" />
                <XAxis dataKey="label" stroke="var(--mut)" fontSize={11} minTickGap={24} />
                <YAxis stroke="var(--mut)" fontSize={11} unit="°C" domain={['auto', 'auto']} />
                <Tooltip
                  contentStyle={{
                    backgroundColor: 'var(--panel)',
                    border: '1px solid var(--line)',
                    borderRadius: 8,
                    color: 'var(--tx)',
                  }}
                  labelFormatter={(_l, items) => items?.[0]?.payload?.fullTime || ''}
                />
                <Legend wrapperStyle={{ fontSize: 12 }} />
                <Line
                  name="Transformer Temperature (°C)"
                  type="monotone"
                  dataKey="temp"
                  stroke="var(--warn)"
                  strokeWidth={2}
                  dot={false}
                  isAnimationActive={false}
                />
              </LineChart>
            </ResponsiveContainer>
          ) : (
            <div className="mut" style={{ display: 'grid', placeItems: 'center', height: '100%' }}>
              Awaiting thermal history samples...
            </div>
          )}
        </div>
        <p className="health-note">
          Advisory screening only. Power calculations use measured phase voltages, currents, and power factor (or 0.92 nominal PF when PF is omitted by firmware).
        </p>
      </section>

      {/* Bus & Feeder Voltage Trend */}
      <section className="panel">
        <div className="ph2">
          <h3>📈 Bus &amp; Feeder Voltage Trend (V)</h3>
          <div className="ph2-controls">
            <label>
              <input type="checkbox" checked={showUp} onChange={(e) => setShowUp(e.target.checked)} /> Show upstream bus
            </label>
            <span className="seg" role="group" aria-label="Voltage time range">
              {[
                { h: 1, label: '1 h' },
                { h: 6, label: '6 h' },
                { h: 24, label: '24 h' },
                { h: 0, label: 'All' },
              ].map((opt) => (
                <button
                  key={opt.h}
                  type="button"
                  aria-pressed={rangeV === opt.h}
                  onClick={() => setRangeV(opt.h)}
                >
                  {opt.label}
                </button>
              ))}
            </span>
          </div>
        </div>
        <div className="cv">
          {voltageChartData.length > 0 ? (
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={voltageChartData}>
                <CartesianGrid stroke="var(--line)" strokeDasharray="3 3" />
                <XAxis dataKey="label" stroke="var(--mut)" fontSize={11} minTickGap={24} />
                <YAxis stroke="var(--mut)" fontSize={11} domain={[0, Math.max(cfg.over + 20, 270)]} unit=" V" />
                <ReferenceArea y1={cfg.min} y2={cfg.over} fill="var(--ok)" fillOpacity={0.07} />
                <Tooltip
                  contentStyle={{
                    backgroundColor: 'var(--panel)',
                    border: '1px solid var(--line)',
                    borderRadius: 8,
                    color: 'var(--tx)',
                  }}
                  labelFormatter={(_l, items) => items?.[0]?.payload?.fullTime || ''}
                />
                <Legend wrapperStyle={{ fontSize: 12 }} />
                <Line name="L1 Downstream (V)" type="monotone" dataKey="d1" stroke="var(--p1)" strokeWidth={2} dot={false} isAnimationActive={false} />
                <Line name="L2 Downstream (V)" type="monotone" dataKey="d2" stroke="var(--p2)" strokeWidth={2} dot={false} isAnimationActive={false} />
                <Line name="L3 Downstream (V)" type="monotone" dataKey="d3" stroke="var(--p3)" strokeWidth={2} dot={false} isAnimationActive={false} />
                {showUp && (
                  <>
                    <Line name="L1 Upstream (V)" type="monotone" dataKey="u1" stroke="var(--p1)" strokeWidth={1.2} strokeDasharray="5 4" dot={false} isAnimationActive={false} />
                    <Line name="L2 Upstream (V)" type="monotone" dataKey="u2" stroke="var(--p2)" strokeWidth={1.2} strokeDasharray="5 4" dot={false} isAnimationActive={false} />
                    <Line name="L3 Upstream (V)" type="monotone" dataKey="u3" stroke="var(--p3)" strokeWidth={1.2} strokeDasharray="5 4" dot={false} isAnimationActive={false} />
                  </>
                )}
              </LineChart>
            </ResponsiveContainer>
          ) : (
            <div className="mut" style={{ display: 'grid', placeItems: 'center', height: '100%' }}>
              Awaiting voltage telemetry...
            </div>
          )}
        </div>
        <p className="mut" style={{ margin: '10px 0 0', fontSize: 12 }}>
          Shaded zone marks nominal/healthy voltage band. Dashed traces show upstream feeder voltage.
        </p>
      </section>

      {/* Feeder Current & Imbalance Trend */}
      <section className="panel">
        <div className="ph2">
          <h3>⚡ Feeder Current &amp; Imbalance Trend (A / %)</h3>
          <div className="ph2-controls">
            <label>
              <input type="checkbox" checked={showNeu} onChange={(e) => setShowNeu(e.target.checked)} /> Show neutral
            </label>
            <label>
              <input type="checkbox" checked={showImb} onChange={(e) => setShowImb(e.target.checked)} /> Show imbalance %
            </label>
            <span className="seg" role="group" aria-label="Current chart time range">
              {[
                { h: 1, label: '1 h' },
                { h: 6, label: '6 h' },
                { h: 24, label: '24 h' },
                { h: 0, label: 'All' },
              ].map((opt) => (
                <button
                  key={opt.h}
                  type="button"
                  aria-pressed={rangeI === opt.h}
                  onClick={() => setRangeI(opt.h)}
                >
                  {opt.label}
                </button>
              ))}
            </span>
          </div>
        </div>
        <div className="cv">
          {currentChartData.length > 0 ? (
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={currentChartData}>
                <CartesianGrid stroke="var(--line)" strokeDasharray="3 3" />
                <XAxis dataKey="label" stroke="var(--mut)" fontSize={11} minTickGap={24} />
                <YAxis yAxisId="left" stroke="var(--mut)" fontSize={11} unit=" A" />
                <YAxis yAxisId="right" orientation="right" stroke="var(--mut)" fontSize={11} unit="%" domain={[0, 'auto']} />
                <Tooltip
                  contentStyle={{
                    backgroundColor: 'var(--panel)',
                    border: '1px solid var(--line)',
                    borderRadius: 8,
                    color: 'var(--tx)',
                  }}
                  labelFormatter={(_l, items) => items?.[0]?.payload?.fullTime || ''}
                />
                <Legend wrapperStyle={{ fontSize: 12 }} />
                <Line yAxisId="left" name="L1 Current (A)" type="monotone" dataKey="c1" stroke="var(--p1)" strokeWidth={2} dot={false} isAnimationActive={false} />
                <Line yAxisId="left" name="L2 Current (A)" type="monotone" dataKey="c2" stroke="var(--p2)" strokeWidth={2} dot={false} isAnimationActive={false} />
                <Line yAxisId="left" name="L3 Current (A)" type="monotone" dataKey="c3" stroke="var(--p3)" strokeWidth={2} dot={false} isAnimationActive={false} />
                {showNeu && (
                  <Line yAxisId="left" name="Neutral (A)" type="monotone" dataKey="n" stroke="var(--warn)" strokeDasharray="6 4" strokeWidth={2} dot={false} isAnimationActive={false} />
                )}
                {showImb && (
                  <Line yAxisId="right" name="Imbalance (%)" type="monotone" dataKey="imb" stroke="var(--bad)" strokeDasharray="2 2" strokeWidth={1.5} dot={false} isAnimationActive={false} />
                )}
              </LineChart>
            </ResponsiveContainer>
          ) : (
            <div className="mut" style={{ display: 'grid', placeItems: 'center', height: '100%' }}>
              Awaiting current telemetry...
            </div>
          )}
        </div>
        <p className="mut" style={{ margin: '10px 0 0', fontSize: 12 }}>
          Solid lines = L1/L2/L3 currents (A). Dashed amber = neutral current (A). Right axis = current imbalance (%).
        </p>
      </section>

      {/* Voltage Sag & Swell History */}
      <section className="panel">
        <div className="ph2">
          <h3>📉 Voltage Sag &amp; Swell History</h3>
          <span className="mut">
            {sagEvents.length} event{sagEvents.length === 1 ? '' : 's'}
          </span>
        </div>
        <div className="tw">
          <table>
            <thead>
              <tr>
                <th>#</th>
                <th>Event Type</th>
                <th>Phase</th>
                <th>Peak / Min (V)</th>
                <th>Started</th>
                <th>Ended</th>
                <th>Duration</th>
              </tr>
            </thead>
            <tbody>
              {sagEvents.length > 0 ? (
                [...sagEvents].reverse().map((e, i, arr) => (
                  <tr key={`${e.phase}-${e.start}-${i}`}>
                    <td className="num">{arr.length - i}</td>
                    <td>
                      <span className={`chip s-${e.kind === 'SWELL' ? 'warn' : 'bad'}`}>VOLTAGE {e.kind}</span>
                    </td>
                    <td>
                      <b>{e.phase}</b>
                    </td>
                    <td className="num">{e.ext.toFixed(1)} V</td>
                    <td className="num">{fmtDateTime(e.start)}</td>
                    <td className="num">{e.end ? fmtDateTime(e.end) : 'Active'}</td>
                    <td className="num">{fmtDuration(((e.end || nowMs) - e.start) / 1000)}</td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td colSpan={7} className="mut">
                    No voltage sag or swell events detected.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Feeder Fault & Restoration Log */}
      <section className="panel">
        <div className="ph2">
          <h3>🔧 Feeder Fault &amp; Restoration Log</h3>
        </div>
        <div className="tw">
          <table>
            <thead>
              <tr>
                <th>#</th>
                <th>Feeder / Fuse</th>
                <th>Condition</th>
                <th>Occurred At</th>
                <th>Restored At</th>
                <th>Outage Duration</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {events.length > 0 ? (
                [...events].reverse().map((e, i, arr) => (
                  <tr key={`${e.fuse}-${e.start}-${i}`} className={e.end ? '' : 'act'}>
                    <td className="num">{arr.length - i}</td>
                    <td>
                      <b>{e.fuse}</b>
                    </td>
                    <td>
                      <span className={`chip s-${STATE_META[e.type][0]}`}>{STATE_META[e.type][1]}</span>
                    </td>
                    <td className="num">{fmtDateTime(e.start)}</td>
                    <td className="num">{e.end ? fmtDateTime(e.end) : 'Active'}</td>
                    <td className="num">{fmtDuration(((e.end || nowMs) - e.start) / 1000)}</td>
                    <td>
                      <span className={`chip s-${e.end ? 'ok' : 'bad'}`}>{e.end ? 'Cleared' : 'Active'}</span>
                    </td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td colSpan={7} className="mut">
                    {points.length > 0 ? 'No feeder fault events recorded in loaded window.' : 'No telemetry loaded yet.'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* AI Health Forecast & Site Location */}
      <div className="split-grid">
        <section className="panel">
          <div className="ph2">
            <h3>🤖 AI Health Forecast</h3>
            <span className="ml-pill">{prediction?.ml?.active ? prediction.ml.model : 'Predictive Screening'}</span>
          </div>
          {prediction?.ready && prediction.health ? (
            <div className="health-grid">
              <div className="health-stat">
                <span className="mut">Current Health Index</span>
                <span className="value num">{prediction.health.current}%</span>
                <div className="bar-track">
                  <div
                    className="bar-fill"
                    style={{
                      width: `${prediction.health.current}%`,
                      background: prediction.health.current < 70 ? 'var(--warn)' : 'var(--ok)',
                    }}
                  />
                </div>
              </div>
              <div className="health-stat">
                <span className="mut">Predicted (15 min)</span>
                <span className="value num">{prediction.health.predicted}%</span>
                <div className="mut" style={{ fontSize: 12, textTransform: 'none' }}>
                  Trend: {prediction.health.direction}
                </div>
              </div>
              {prediction.ml?.active && (
                <div className="health-stat">
                  <span className="mut">XGBoost Risk Classification</span>
                  <span className="value">{prediction.ml.riskLabel}</span>
                  <div className="mut" style={{ fontSize: 12, textTransform: 'none' }}>
                    Failure prob: {prediction.ml.failureProbability}% · Confidence: {prediction.ml.confidence}%
                  </div>
                </div>
              )}
            </div>
          ) : (
            <p className="mut" style={{ fontSize: 13 }}>
              Awaiting live telemetry samples for XGBoost / regression health forecasting.
            </p>
          )}
        </section>

        <section className="panel">
          <div className="ph2">
            <h3>📍 Substation Site Location</h3>
            <span className="mut num">9.018472, 38.750917</span>
          </div>
          <div style={{ borderRadius: 8, overflow: 'hidden', border: '1px solid var(--line)', height: 185 }}>
            <iframe
              title="HYAT Substation Site Map"
              width="100%"
              height="100%"
              src="https://maps.google.com/maps?q=9.018472,38.750917&t=&z=15&ie=UTF8&iwloc=B&output=embed"
              style={{ border: 0 }}
              loading="lazy"
            />
          </div>
        </section>
      </div>

      {/* Footer */}
      <footer className="mut">
        Source: {cfg.ch || '(demo)'} • Local Time • Nominal band: {cfg.min}–{cfg.over} V • Dead bus ≤ {cfg.dead} V • High-resistance ratio &lt; {cfg.sag}% of upstream.
      </footer>

      {/* System Configuration Modal */}
      <dialog ref={dlgRef}>
        <form onSubmit={saveConfig}>
          <h2>⚙ System Configuration</h2>
          <fieldset className="sim-settings">
            <legend>SIM module &amp; GPRS</legend>
            <div className="fg">
              <label>
                SIM module model
                <input className="tx-input" placeholder="e.g. SIM800L" maxLength={64}
                  value={draftCfg.simModule}
                  onChange={(e) => setDraftCfg({ ...draftCfg, simModule: e.target.value })} />
              </label>
              <label>
                Mobile carrier
                <input className="tx-input" placeholder="Network operator" maxLength={64}
                  value={draftCfg.simCarrier}
                  onChange={(e) => setDraftCfg({ ...draftCfg, simCarrier: e.target.value })} />
              </label>
              <label>
                Access point name (APN)
                <input className="tx-input" placeholder="Carrier-provided APN" maxLength={100}
                  autoCapitalize="none" spellCheck={false} value={draftCfg.simApn}
                  onChange={(e) => setDraftCfg({ ...draftCfg, simApn: e.target.value })} />
              </label>
              <label>
                Firmware version
                <input className="tx-input" maxLength={48} value={draftCfg.firmware}
                  onChange={(e) => setDraftCfg({ ...draftCfg, firmware: e.target.value })} />
              </label>
            </div>
            <label className="sim-endpoint">
              HTTP relay address
              <input className="tx-input" readOnly value={relayUrl} onFocus={(e) => e.target.select()} />
            </label>
            <p>Save &amp; Apply keeps these details in this browser only. Configure the modem separately.
              Never enter passwords, PINs or keys here.</p>
            <a className="btn" download="HYAT-SIM-setup.txt"
              href={'data:text/plain;charset=utf-8,' + encodeURIComponent(simNotes)}>
              Download SIM setup notes
            </a>
          </fieldset>
          <div className="fg">
            <label>
              Telemetry Channel ID
              <input
                className="tx-input"
                inputMode="text"
                value={draftCfg.ch}
                onChange={(e) => setDraftCfg({ ...draftCfg, ch: e.target.value })}
                placeholder="local-tx001 or ThingSpeak ID"
              />
            </label>
            <label>
              Read API Key
              <input
                className="tx-input"
                autoComplete="off"
                value={draftCfg.key}
                onChange={(e) => setDraftCfg({ ...draftCfg, key: e.target.value })}
                placeholder="Optional for ThingSpeak"
              />
            </label>
            <label>
              Sample Window
              <select
                className="tx-select"
                value={draftCfg.n}
                onChange={(e) => setDraftCfg({ ...draftCfg, n: Number(e.target.value) })}
              >
                <option value={100}>100</option>
                <option value={300}>300</option>
                <option value={1000}>1000</option>
                <option value={2000}>2000</option>
                <option value={8000}>8000</option>
              </select>
            </label>
            <label>
              Poll Interval
              <select
                className="tx-select"
                value={draftCfg.every}
                onChange={(e) => setDraftCfg({ ...draftCfg, every: Number(e.target.value) })}
              >
                <option value={15}>15 seconds</option>
                <option value={20}>20 seconds</option>
                <option value={30}>30 seconds</option>
                <option value={60}>1 minute</option>
              </select>
            </label>
            <label>
              Dead-Bus Threshold (V)
              <input
                className="tx-input"
                type="number"
                step="0.1"
                min={0}
                value={draftCfg.dead}
                onChange={(e) => setDraftCfg({ ...draftCfg, dead: Number(e.target.value) })}
              />
            </label>
            <label>
              Healthy Min Voltage (V)
              <input
                className="tx-input"
                type="number"
                step="1"
                min={0}
                value={draftCfg.min}
                onChange={(e) => setDraftCfg({ ...draftCfg, min: Number(e.target.value) })}
              />
            </label>
            <label>
              Overvoltage Limit (V)
              <input
                className="tx-input"
                type="number"
                step="1"
                min={0}
                value={draftCfg.over}
                onChange={(e) => setDraftCfg({ ...draftCfg, over: Number(e.target.value) })}
              />
            </label>
            <label>
              High-Resistance Ratio (% of Up)
              <input
                className="tx-input"
                type="number"
                step="1"
                min={10}
                max={99}
                value={draftCfg.sag}
                onChange={(e) => setDraftCfg({ ...draftCfg, sag: Number(e.target.value) })}
              />
            </label>
            <label>
              Display Theme
              <select
                className="tx-select"
                value={draftCfg.theme}
                onChange={(e) => setDraftCfg({ ...draftCfg, theme: e.target.value as ThemeMode })}
              >
                <option value="dark">Control Room (Dark)</option>
                <option value="light">Daylight</option>
                <option value="field">Field (High Contrast)</option>
              </select>
            </label>
          </div>
          <div className="fa">
            <button type="button" className="btn" onClick={() => launchDemo(false)}>
              Preview: Healthy Load
            </button>
            <button type="button" className="btn" onClick={() => launchDemo(true)}>
              Preview: Active Fault &amp; Sag/Swell
            </button>
            <button type="button" className="btn" onClick={() => dlgRef.current?.close()}>
              Cancel
            </button>
            <button className="btn pri" type="submit">
              Save &amp; Apply
            </button>
          </div>
        </form>
      </dialog>
    </div>
  );
}

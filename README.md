# HYAT · TX-001 Commercial & Industrial Power and Feeder Monitor

Commercial & industrial three-phase feeder protection, power-quality, thermal loading, and AI health monitoring platform — running Next.js + Prisma Postgres on Vercel with an optional XGBoost ML inference server on Railway (`ml_server/`), plus standalone Python Flask parity in `server/TX001_production12.py`.

## Architecture

- **Web & Telemetry API (Next.js / Vercel)**:
  - **Dashboard & Auth**: `app/login/page.tsx`, `components/Dashboard.tsx`, `lib/auth.ts`, `lib/tx001.ts`
    - 3-phase upstream/downstream feeder lanes (`L1` / `L2` / `L3`) with SVG fuse status & neutral bus monitoring
    - 13 commercial electrical KPIs (kW, kVA, kVAR, PF, Hz, voltage/current imbalance, phase sequence, availability, fault events, MTTR, CSQ)
    - Transformer thermal & loading screening with live temperature, voltage, and current/imbalance charts
    - Voltage sag/swell & feeder fault logs with live duration counters and CSV export
    - Control Room (Dark), Daylight, and Field (High Contrast) themes + System Configuration modal (`local-tx001` or ThingSpeak channel ID, healthy/fault simulation previews)
  - **TX-001 Ingestion & Query Endpoints**:
    - `GET / POST /api/update` (and `/api/data`, `/update`): accepts firmware v6.0 telemetry (`field1..8`, `u1..3`, `d1..3`, `i1..3`, `in`, `temperature_c`, `pf`, `freq`/`hz`, `vthd`, `ithd`, `kwh`, `load_pct`, `seq`, `al`, `status`, `device`, `ts`) with optional `TX_KEY` / `TX_DEVICES_JSON` HMAC-SHA256 signature & replay protection
    - `GET /api/feeds`: returns local stored feeds (or proxies numeric ThingSpeak channels)
    - `GET /api/latest`, `GET /api/health`, `GET /api/version`
    - `GET / POST /api/readings`, `GET /api/predict` (connects to `ML_SERVER_URL` with regression fallback)
- **ML Server (`ml_server/`)**: XGBoost model deployed on Railway (`nixpacks.toml`, `Procfile`).
- **Standalone Python Server (`server/TX001_production12.py`)**: Self-contained Flask reference server (`v6.4.0-production`).

## Local Development

```bash
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) and sign in with your configured operator credentials.

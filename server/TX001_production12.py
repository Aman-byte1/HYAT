"""
TX-001 Commercial & Industrial Telemetry Server + Dashboard (v6.4.0-production).

Works with firmware v6.0:   FLASK_URL_BASE = "http://<server>:5000/api/update"
Accepts GET (query) and POST (form / JSON) and legacy /api/data and /update paths.

Production-grade commercial release:
- Server-side view authentication (no client-side credential hashes / backdoors).
- Hardened ingest validation, request size limits, security headers, structured logging.
- Commercial dashboard typography: Inter + JetBrains Mono, standard type scale,
  sentence-case headings with uppercase eyebrow labels, consistent units.
Run behind gunicorn / systemd in production; never expose Flask dev server directly.
"""
import hmac
import hashlib
import ipaddress
import json
import os
import re
import logging
import threading
import time
from datetime import datetime, timezone, timedelta
from pathlib import Path as _Path

from flask import Flask, request, jsonify, Response

APP_VERSION = "6.4.0-production"
_STARTED_AT = time.time()

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s [tx001] %(message)s")
log = logging.getLogger("tx001")

app = Flask(__name__)
# Production hardening: reject oversized telemetry posts early.
app.config["MAX_CONTENT_LENGTH"] = 32 * 1024
app.config["JSON_SORT_KEYS"] = False

DATA_FILE = os.environ.get("TX_DATA", "telemetry_store.jsonl")
OLD_JSON = "telemetry_store.json"
MAX_FEEDS = int(os.environ.get("TX_MAX_FEEDS", "20000"))
DEVICES_FILE = os.environ.get("TX_DEVICES", "devices.json")
DEFAULT_ID = os.environ.get("TX_DEVICE_ID", "TX-001")
MIN_GAP_S = float(os.environ.get("TX_MIN_GAP", "1.5"))
TRUST_PROXY = os.environ.get("TX_TRUST_PROXY", "0") == "1"
LOCK = threading.RLock()


@app.after_request
def _security_headers(resp):
    resp.headers.setdefault("X-Content-Type-Options", "nosniff")
    resp.headers.setdefault("X-Frame-Options", "DENY")
    resp.headers.setdefault("Referrer-Policy", "no-referrer")
    resp.headers.setdefault("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
    # Dashboard loads Google Fonts + jsDelivr charts; keep CSP permissive-but-bounded.
    csp = ("default-src 'self'; script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; "
           "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "
           "font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'")
    resp.headers.setdefault("Content-Security-Policy", csp)
    return resp


@app.errorhandler(413)
def _too_large(_e):
    return fail(413, "ERR payload too large")


@app.errorhandler(400)
def _bad(_e):
    return fail(400, "ERR bad data")


@app.errorhandler(404)
def _nf(_e):
    if request.path.startswith("/api/"):
        return jsonify({"error": "not found"}), 404
    return fail(404, "Not found")


@app.errorhandler(500)
def _srv(_e):
    log.exception("unhandled error on %s", request.path)
    if request.path.startswith("/api/"):
        return jsonify({"error": "internal error"}), 500
    return fail(500, "Internal error")


def _read_lines(path):
    out = []
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                e = json.loads(line)
            except ValueError:
                continue
            if isinstance(e, dict):
                out.append(e)
    return out


def _write_atomic(feeds):
    tmp = DATA_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        for e in feeds:
            f.write(json.dumps(e, separators=(",", ":")) + "\n")
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, DATA_FILE)


def load_feeds():
    feeds = []
    try:
        if os.path.exists(DATA_FILE):
            feeds = _read_lines(DATA_FILE)
        elif os.path.exists(OLD_JSON):
            with open(OLD_JSON, "r", encoding="utf-8") as f:
                d = json.load(f)
            if isinstance(d, list):
                feeds = [e for e in d if isinstance(e, dict)]
    except Exception as ex:
        log.warning("Load warning: %s", ex)
    feeds = feeds[-MAX_FEEDS:]
    try:
        _write_atomic(feeds)
    except Exception as ex:
        log.warning("Save warning: %s", ex)
    return feeds


FEEDS = load_feeds()
FILE_LINES = len(FEEDS)
SEEN = {e["tsk"] for e in FEEDS if e.get("tsk")}
LAST_SEEN = {}
_replay = {}
_last_req = {}


def store(entry):
    global FILE_LINES
    with LOCK:
        entry["entry_id"] = (FEEDS[-1]["entry_id"] + 1) if FEEDS else 1
        FEEDS.append(entry)
        if entry.get("tsk"):
            SEEN.add(entry["tsk"])
        if len(FEEDS) > MAX_FEEDS:
            del FEEDS[:len(FEEDS) - MAX_FEEDS]
        try:
            with open(DATA_FILE, "a", encoding="utf-8") as f:
                f.write(json.dumps(entry, separators=(",", ":")) + "\n")
                f.flush()
                os.fsync(f.fileno())
            FILE_LINES += 1
            if FILE_LINES > 2 * MAX_FEEDS:
                _write_atomic(FEEDS)
                FILE_LINES = len(FEEDS)
                SEEN.clear()
                SEEN.update(e["tsk"] for e in FEEDS if e.get("tsk"))
        except Exception as ex:
            log.warning("Save warning: %s", ex)
        return entry["entry_id"]


_dev_cache = {"mtime": None, "data": {}}


def devices():
    """Load and cache devices.json. Returns {} on any problem (fail-closed per-device)."""
    try:
        m = os.path.getmtime(DEVICES_FILE)
    except OSError:
        return {}
    if m != _dev_cache["mtime"]:
        try:
            with open(DEVICES_FILE, "r", encoding="utf-8") as f:
                data = json.load(f)
            _dev_cache["data"] = data if isinstance(data, dict) else {}
        except (OSError, ValueError) as ex:
            log.warning("devices.json unreadable: %s", ex)
            return _dev_cache["data"] if isinstance(_dev_cache["data"], dict) else {}
        _dev_cache["mtime"] = m
    return _dev_cache["data"] if isinstance(_dev_cache["data"], dict) else {}


def device_cfg(dev_id):
    devs = devices()
    if devs:
        return devs.get(dev_id)
    key = os.environ.get("TX_KEY", "")
    if key:
        return {"key": key} if dev_id == DEFAULT_ID else None
    return {"open": True}


def client_ip():
    if TRUST_PROXY:
        xff = request.headers.get("X-Forwarded-For", "")
        if xff:
            return xff.split(",")[0].strip()
    return request.remote_addr or ""


def ip_allowed(cfg, ip):
    nets = cfg.get("allow") or []
    if not nets:
        return True
    try:
        a = ipaddress.ip_address(ip)
        return any(a in ipaddress.ip_network(n, strict=False) for n in nets)
    except ValueError:
        return False


def split_sig(raw):
    i = raw.rfind("&sig=")
    return (raw, None) if i < 0 else (raw[:i], raw[i + 5:])


def fail(code, text):
    return Response(text, status=code, mimetype="text/plain")


def check_device(dev_id, payload, raw):
    cfg = device_cfg(dev_id)
    if cfg is None:
        return fail(401, "ERR unknown device"), None
    if not ip_allowed(cfg, client_ip()):
        return fail(403, "ERR ip not allowed"), None
    now = time.time()
    with LOCK:
        if now - _last_req.get(dev_id, 0) < MIN_GAP_S:
            return fail(429, "ERR too fast"), None
        _last_req[dev_id] = now
    if cfg.get("open"):
        return None, None
    key = cfg["key"]
    body, sig = split_sig(raw)
    if sig:
        want = hmac.new(key.encode(), body.encode(), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(want, sig.lower()):
            return fail(401, "ERR bad signature"), None
        try:
            boot, ctr = int(payload["boot"]), int(payload["ctr"])
        except (KeyError, ValueError, TypeError):
            return fail(400, "ERR boot/ctr missing"), None
        with LOCK:
            last = _replay.get(dev_id)
            if last and last[0] == boot and ctr <= last[1]:
                return fail(409, "ERR replay"), None
        return None, (boot, ctr)
    if cfg.get("require_sig"):
        return fail(401, "ERR signature required"), None
    if not hmac.compare_digest(str(payload.get("key", "")), key):
        return fail(401, "ERR bad key"), None
    return None, None


@app.before_request
def view_login():
    # Production: "/" serves the public login shell; only telemetry APIs require auth.
    # (Original code also gated "/", which forced a double browser-popup + app login.)
    if request.path not in ("/api/feeds", "/api/latest", "/api/health"):
        return None
    u, p = os.environ.get("TX_VIEW_USER", ""), os.environ.get("TX_VIEW_PASS", "")
    if not (u and p):
        return None
    a = request.authorization
    if a and hmac.compare_digest(a.username or "", u) and hmac.compare_digest(a.password or "", p):
        return None
    return Response("Login required", 401, {"WWW-Authenticate": 'Basic realm="TX-001"'})


HTML_PAGE = r"""<!DOCTYPE html>
<html lang="en" data-theme="dark">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>TX-001 · Commercial &amp; Industrial Power and Feeder Monitor</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=JetBrains+Mono:wght@500;600;700&display=swap" rel="stylesheet">
<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.7/dist/chart.umd.min.js" async></script>
<style>
/* ═══════════════════════════════════════════════════════
   THEME VARIABLES
   ═══════════════════════════════════════════════════════ */
:root{
  /* Type system — commercial standard (Inter UI / JetBrains Mono numerals) */
  --font-sans:'Inter',system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;
  --font-mono:'JetBrains Mono','Cascadia Code','Fira Code',monospace;
  --fs-xs:11px;--fs-sm:12px;--fs-base:13px;--fs-md:14px;--fs-lg:16px;
  --fs-xl:20px;--fs-2xl:24px;--fs-3xl:28px;--fs-4xl:32px;
  --lh-tight:1.2;--lh-normal:1.5;--lh-relaxed:1.6;
  --ls-eyebrow:.06em;--ls-head:-.01em;
  --bg:#0a0e17;--panel:#111827;--panel2:#1a2332;--line:#1e2d3d;
  --tx:#f1f5f9;--tx2:#cbd5e1;--mut:#7a8ea3;
  --ok:#10b981;--warn:#f59e0b;--bad:#ef4444;--acc:#3b82f6;--onacc:#ffffff;
  --p1:#60a5fa;--p2:#a78bfa;--p3:#e2e8f0;
  --band:rgba(16,185,129,.07);--r:10px;
  --shadow:0 4px 24px rgba(0,0,0,.35);--shadow-sm:0 2px 8px rgba(0,0,0,.2);
  --glow-ok:0 0 20px rgba(16,185,129,.25);--glow-bad:0 0 20px rgba(239,68,68,.3);--glow-warn:0 0 20px rgba(245,158,11,.25);
  --gradient:linear-gradient(135deg,#1e3a5f 0%,#0a0e17 50%,#1a1030 100%);
  --login-gradient:linear-gradient(135deg,#0f172a 0%,#1e1b4b 40%,#0c1e3a 100%);
}
[data-theme=light]{
  --bg:#f0f4f8;--panel:#ffffff;--panel2:#f8fafc;--line:#e2e8f0;
  --tx:#0f172a;--tx2:#334155;--mut:#64748b;
  --ok:#059669;--warn:#d97706;--bad:#dc2626;--acc:#2563eb;--onacc:#ffffff;
  --p1:#2563eb;--p2:#7c3aed;--p3:#334155;
  --band:rgba(5,150,105,.08);
  --shadow:0 4px 24px rgba(0,0,0,.08);--shadow-sm:0 2px 8px rgba(0,0,0,.05);
  --glow-ok:0 0 12px rgba(5,150,105,.15);--glow-bad:0 0 12px rgba(220,38,38,.15);--glow-warn:0 0 12px rgba(217,119,6,.15);
  --gradient:linear-gradient(135deg,#f0f4f8 0%,#e0e7ff 100%);
  --login-gradient:linear-gradient(135deg,#eff6ff 0%,#e0e7ff 40%,#f0f4f8 100%);
}
[data-theme=field]{
  --bg:#000000;--panel:#0d0d0d;--panel2:#1a1a1a;--line:#333333;
  --tx:#ffffff;--tx2:#e5e5e5;--mut:#a3a3a3;
  --ok:#22c55e;--warn:#eab308;--bad:#f43f5e;--acc:#06b6d4;--onacc:#000000;
  --p1:#06b6d4;--p2:#e879f9;--p3:#ffffff;
  --band:rgba(34,197,94,.12);
  --shadow:0 4px 24px rgba(0,0,0,.6);--shadow-sm:0 2px 8px rgba(0,0,0,.4);
  --glow-ok:0 0 24px rgba(34,197,94,.35);--glow-bad:0 0 24px rgba(244,63,94,.35);--glow-warn:0 0 24px rgba(234,179,8,.3);
  --gradient:linear-gradient(135deg,#000 0%,#0a1a0a 100%);
  --login-gradient:linear-gradient(135deg,#000 0%,#0a1628 40%,#000 100%);
}

/* ═══════════════════════════════════════════════════════
   RESET & BASE
   ═══════════════════════════════════════════════════════ */
*{box-sizing:border-box;margin:0;padding:0}[hidden]{display:none!important}
body{background:var(--bg);color:var(--tx);font:400 var(--fs-md)/var(--lh-relaxed) var(--font-sans)-webkit-font-smoothing:antialiased}
h1,h2,h3{font-weight:700;letter-spacing:var(--ls-head);line-height:var(--lh-tight);text-wrap:balance}
.num{font-family:var(--font-mono);font-variant-numeric:tabular-nums;font-weight:600}
.mut{color:var(--mut)}.tx2{color:var(--tx2)}
a{color:var(--acc);text-decoration:none}a:hover{text-decoration:underline}
button,input,select{font:inherit;color:inherit;border:none;outline:none}
:focus-visible{outline:2px solid var(--acc);outline-offset:2px;border-radius:4px}
::selection{background:var(--acc);color:var(--onacc)}

/* ═══════════════════════════════════════════════════════
   BUTTONS
   ═══════════════════════════════════════════════════════ */
.btn{
  background:var(--panel2);border:1px solid var(--line);border-radius:8px;
  padding:.5rem 1rem;cursor:pointer;font-size:13px;font-weight:600;
  letter-spacing:.01em;transition:all .2s ease;display:inline-flex;align-items:center;gap:6px}
.btn:hover{border-color:var(--acc);background:color-mix(in srgb,var(--acc) 10%,var(--panel2));transform:translateY(-1px);box-shadow:var(--shadow-sm)}
.btn:active{transform:translateY(0)}
.btn.pri{background:var(--acc);border-color:var(--acc);color:var(--onacc);font-weight:700}
.btn.pri:hover{background:color-mix(in srgb,var(--acc) 85%,white);box-shadow:0 0 16px color-mix(in srgb,var(--acc) 40%,transparent)}

/* ═══════════════════════════════════════════════════════
   STATUS CLASSES
   ═══════════════════════════════════════════════════════ */
.s-ok{--c:var(--ok);--cs:var(--ok)}.s-bad{--c:var(--bad);--cs:var(--bad)}
.s-warn{--c:var(--warn);--cs:var(--warn)}.s-off{--c:var(--mut);--cs:var(--mut)}
.dot{display:inline-block;width:10px;height:10px;border-radius:50%;background:var(--cs);box-shadow:var(--glow-ok)}
.s-bad .dot{box-shadow:var(--glow-bad)}.s-warn .dot{box-shadow:var(--glow-warn)}.s-off .dot{box-shadow:none}
.pill{display:inline-flex;align-items:center;gap:8px;padding:6px 14px;border:1px solid var(--line);border-radius:99px;background:var(--panel);font-size:var(--fs-base);font-weight:600}
.chip{display:inline-block;padding:3px 10px;border:1px solid var(--cs);color:var(--cs);border-radius:6px;font-size:var(--fs-xs);font-weight:700;letter-spacing:.05em;text-transform:uppercase}

/* ═══════════════════════════════════════════════════════
   FORM INPUTS
   ═══════════════════════════════════════════════════════ */
input,select{background:var(--bg);border:1.5px solid var(--line);border-radius:8px;padding:10px 14px;width:100%;font-size:var(--fs-md);transition:border-color .2s,box-shadow .2s}
input:focus,select:focus{border-color:var(--acc);box-shadow:0 0 0 3px color-mix(in srgb,var(--acc) 15%,transparent)}

/* ═══════════════════════════════════════════════════════
   LOGIN PAGE
   ═══════════════════════════════════════════════════════ */
#login{position:fixed;inset:0;display:grid;place-items:center;background:var(--login-gradient);z-index:50}
#loginForm{
  width:min(400px,90vw);background:var(--panel);border:1px solid var(--line);
  border-radius:16px;padding:36px 32px;box-shadow:var(--shadow);
  backdrop-filter:blur(10px)}
#loginForm h1{font-size:var(--fs-3xl);margin-bottom:4px;background:linear-gradient(135deg,var(--acc),var(--p2));-webkit-background-clip:text;-webkit-text-fill-color:transparent;background-clip:text}
#loginForm .subtitle{color:var(--mut);font-size:var(--fs-md);margin-bottom:24px;line-height:1.5}
#loginForm label{display:block;margin:16px 0 6px;color:var(--tx2);font-size:13px;font-weight:600;letter-spacing:.02em;text-transform:uppercase}
#loginForm .btn{width:100%;justify-content:center;margin-top:24px;padding:12px;font-size:15px;border-radius:10px}
#loginErr{color:var(--bad);min-height:1.5em;margin:12px 0 0;font-size:13px;font-weight:500;text-align:center}
.login-icon{font-size:48px;text-align:center;margin-bottom:16px;filter:drop-shadow(0 0 12px var(--acc))}

/* ═══════════════════════════════════════════════════════
   MAIN LAYOUT
   ═══════════════════════════════════════════════════════ */
.wrap{max-width:1440px;margin:0 auto;padding:20px 24px}
.bar{display:flex;flex-wrap:wrap;gap:16px;justify-content:space-between;align-items:center}
.bar h1{font-size:var(--fs-2xl);font-weight:800;letter-spacing:-.02em;line-height:var(--lh-tight)}
.bar .brand-sub{color:var(--tx2);font-size:var(--fs-base);font-weight:500;margin-top:2px;letter-spacing:.01em}
.tools{display:flex;flex-wrap:wrap;gap:8px;align-items:center}

/* ═══════════════════════════════════════════════════════
   ERROR BANNER
   ═══════════════════════════════════════════════════════ */
.err{margin-top:14px;padding:12px 18px;border:1px solid var(--warn);border-radius:var(--r);background:color-mix(in srgb,var(--warn) 10%,var(--panel));font-size:13px;font-weight:500;display:flex;align-items:center;gap:8px}
.err::before{content:"⚠";font-size:16px}

/* ═══════════════════════════════════════════════════════
   HERO STATUS SECTION
   ═══════════════════════════════════════════════════════ */
.hero,.kpis,.panel{background:var(--panel);border:1px solid var(--line);border-radius:var(--r);margin-top:16px;box-shadow:var(--shadow-sm)}
.hero{border-left:5px solid var(--cs,var(--line));overflow:hidden}
.hero.s-bad{background:color-mix(in srgb,var(--bad) 6%,var(--panel));box-shadow:var(--glow-bad)}
.hero.s-warn{background:color-mix(in srgb,var(--warn) 6%,var(--panel));box-shadow:var(--glow-warn)}
.hero.s-ok{box-shadow:var(--glow-ok)}
.hh{padding:20px 22px;display:flex;gap:14px;align-items:flex-start}
.hh h2{font-size:var(--fs-3xl);font-weight:800;line-height:var(--lh-tight);letter-spacing:-.02em}
.hh p{margin:6px 0 0;font-size:var(--fs-md);color:var(--tx2)}
.hh .dot{width:14px;height:14px;margin-top:8px;flex:none}
@media(prefers-reduced-motion:no-preference){.s-bad .hh .dot{animation:pu 1.2s ease-in-out infinite}@keyframes pu{50%{opacity:.25}}}

/* ═══════════════════════════════════════════════════════
   FEEDER LANES
   ═══════════════════════════════════════════════════════ */
.lane{display:grid;grid-template-columns:130px 120px 1fr 120px 110px 180px;gap:14px;align-items:center;padding:14px 22px;border-top:1px solid var(--line);transition:background .15s}
.lane:hover{background:color-mix(in srgb,var(--acc) 3%,transparent)}
.id{display:flex;align-items:center;gap:10px;white-space:nowrap}
.ph{width:5px;height:32px;border-radius:3px}
.id b{font-size:var(--fs-lg)}.id .mut{font-size:12px}
.node{display:flex;flex-direction:column;gap:2px}.node span,.k .mut,.health-stat .mut{font-size:var(--fs-xs);font-weight:700;text-transform:uppercase;letter-spacing:var(--ls-eyebrow)}
.node b{font-size:var(--fs-xl);line-height:var(--lh-tight);font-weight:700}
.link{display:flex;align-items:center;color:var(--c)}.w{flex:1;min-width:8px;height:3px;background:currentColor;border-radius:2px}
.w.dead{background:repeating-linear-gradient(90deg,var(--mut) 0 5px,transparent 5px 10px);opacity:.5}
.verdict{display:flex;flex-direction:column;gap:4px;align-items:flex-start}

/* ═══════════════════════════════════════════════════════
   NEUTRAL ROW
   ═══════════════════════════════════════════════════════ */
.neutral-card{display:flex;align-items:center;gap:20px;padding:16px 22px;border-top:1px solid var(--line);background:var(--panel2)}
.neutral-card .nval{font-size:var(--fs-2xl);font-weight:700}

/* ═══════════════════════════════════════════════════════
   KPI GRID
   ═══════════════════════════════════════════════════════ */
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));overflow:hidden}
.k{padding:16px 18px;border-right:1px solid var(--line);border-bottom:1px solid var(--line);transition:background .15s}
.k:hover{background:var(--panel2)}
.k .mut{font-size:12px;font-weight:500;text-transform:uppercase;letter-spacing:.03em}
.k .big{font-size:var(--fs-2xl);line-height:var(--lh-tight);display:block;margin:4px 0 2px;font-weight:700;letter-spacing:var(--ls-head)}
.k .sub{font-size:var(--fs-xs);color:var(--mut);font-weight:400;text-transform:none;letter-spacing:0}

/* ═══════════════════════════════════════════════════════
   PANELS & CHARTS
   ═══════════════════════════════════════════════════════ */
.panel{padding:20px 22px}
.panel h3{font-size:var(--fs-lg);font-weight:700;letter-spacing:var(--ls-head)}
.ph2{display:flex;flex-wrap:wrap;gap:12px;justify-content:space-between;align-items:center;margin-bottom:14px}
.ph2 .mut{font-size:13px}
.seg{display:inline-flex;border-radius:8px;overflow:hidden;border:1px solid var(--line)}
.seg button{background:var(--panel2);border:none;border-left:1px solid var(--line);padding:6px 14px;cursor:pointer;font-size:12px;font-weight:600;transition:all .15s}
.seg button:first-child{border-left:none}
.seg button[aria-pressed=true]{background:var(--acc);color:var(--onacc);font-weight:700}
.seg button:hover:not([aria-pressed=true]){background:color-mix(in srgb,var(--acc) 10%,var(--panel2))}
.cv{height:320px;position:relative;margin-top:8px}
.ph2 label{display:inline-flex;gap:6px;align-items:center;font-size:13px;font-weight:500;cursor:pointer}
.ph2 input[type=checkbox]{width:auto;accent-color:var(--acc)}

/* ═══════════════════════════════════════════════════════
   HEALTH / TRANSFORMER SECTION
   ═══════════════════════════════════════════════════════ */
.health-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:14px}
.health-stat{background:var(--panel2);border:1px solid var(--line);border-radius:10px;padding:16px 18px;transition:border-color .2s}
.health-stat:hover{border-color:var(--acc)}
.health-stat .mut{font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:.03em}
.health-stat .value{font-size:var(--fs-2xl);font-weight:700;display:block;margin:6px 0 4px;letter-spacing:var(--ls-head)}
.health-stat input{max-width:120px;background:var(--panel);color:var(--tx);border:1.5px solid var(--line);border-radius:8px;padding:8px 10px;font-size:14px}
.health-note{font-size:12px;color:var(--mut);margin-top:12px;line-height:1.5;padding:10px 14px;background:var(--panel2);border-radius:8px;border-left:3px solid var(--acc)}

/* ═══════════════════════════════════════════════════════
   TABLES
   ═══════════════════════════════════════════════════════ */
.tw{overflow-x:auto;border-radius:8px;border:1px solid var(--line)}
table{width:100%;border-collapse:collapse}
th{text-align:left;padding:10px 14px;border-bottom:2px solid var(--line);white-space:nowrap;color:var(--mut);font-weight:700;background:var(--panel2);font-size:var(--fs-xs);text-transform:uppercase;letter-spacing:var(--ls-eyebrow)}
td{text-align:left;padding:10px 14px;border-bottom:1px solid var(--line);white-space:nowrap;font-size:var(--fs-base)}
tr:hover td{background:color-mix(in srgb,var(--acc) 3%,transparent)}
tr.act td{background:color-mix(in srgb,var(--bad) 6%,transparent)}

/* ═══════════════════════════════════════════════════════
   FOOTER
   ═══════════════════════════════════════════════════════ */
footer{margin:20px 0 12px;font-size:var(--fs-sm);color:var(--mut);text-align:center;padding:14px;border-top:1px solid var(--line)}

/* ═══════════════════════════════════════════════════════
   DIALOG / CONFIG
   ═══════════════════════════════════════════════════════ */
dialog{background:var(--panel);color:var(--tx);border:1px solid var(--line);border-radius:14px;padding:28px;width:min(620px,94vw);box-shadow:0 20px 60px rgba(0,0,0,.5)}
dialog::backdrop{background:rgba(0,0,0,.7);backdrop-filter:blur(4px)}
dialog h2{font-size:var(--fs-xl);font-weight:700;margin-bottom:16px}
.fg{display:grid;grid-template-columns:1fr 1fr;gap:14px}
.fg label{display:block;color:var(--mut);font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:.03em}
.fg label input,.fg label select{margin-top:6px;color:var(--tx)}
.fa{display:flex;flex-wrap:wrap;gap:10px;margin-top:22px;justify-content:flex-end}

/* ═══════════════════════════════════════════════════════
   RESPONSIVE
   ═══════════════════════════════════════════════════════ */
@media(max-width:900px){
  .wrap{padding:12px 14px}
  .lane{grid-template-columns:auto 1fr auto;gap:8px 12px}
  .id,.verdict,.node:nth-child(5){grid-column:1/-1;flex-direction:row;gap:10px;align-items:center}
  .node b{font-size:18px}.hh h2{font-size:22px}
  .fg{grid-template-columns:1fr}
  .bar h1{font-size:20px}
  .k .big{font-size:22px}
  .health-grid{grid-template-columns:1fr}
}
@media print{.tools,#bCfg,.seg,#err{display:none}body{background:#fff;color:#000}}
</style>
</head>
<body>

<div id="login">
  <form id="loginForm" autocomplete="off">
    <div class="login-icon">⚡</div>
    <h1>TX-001 Industrial Monitor</h1>
    <div class="subtitle">Sign in to access the feeder and power-quality telemetry dashboard.</div>
    <label for="username">Operator ID / Username</label><input id="username" required autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Enter your operator ID">
    <label for="password">Access Key / Password</label><input id="password" type="password" required autocomplete="new-password" placeholder="Enter your access key">
    <button class="btn pri" type="submit">⚡ Sign In</button>
    <p id="loginErr" role="alert"></p>
  </form>
</div>

<div id="app" class="wrap" hidden>
  <header class="bar">
    <div><h1>TX-001 · Commercial &amp; Industrial Power Monitor</h1><div class="brand-sub">Three-phase feeder protection · Power quality · Energy telemetry</div></div>
    <div class="tools">
      <span id="link" class="pill s-off"><i class="dot"></i><span id="linkTxt">No telemetry</span></span>
      <button class="btn" id="bRef">↻ Refresh</button><button class="btn" id="bTheme">🎨 Theme</button><button class="btn" id="bCfg">⚙ Configuration</button>
      <button class="btn" id="bLog">📋 Export Faults</button><button class="btn" id="bRaw">📊 Export Data</button><button class="btn" id="bOut">🚪 Sign Out</button>
    </div>
  </header>
  <div id="err" class="err" role="alert" hidden></div>

  <section class="hero s-off" id="hero" aria-live="polite">
    <div class="hh"><i class="dot"></i><div><h2 id="stmt">Awaiting Telemetry</h2><p class="mut" id="stmtSub"></p></div></div>
    <div id="lanes"></div>
    <div class="neutral-card" id="neutralRow" hidden>
      <div class="mut" style="min-width:110px">Neutral Bus (N)</div>
      <div><span class="mut" style="font-size:12px;text-transform:uppercase;letter-spacing:.03em">Neutral Current</span><div class="nval num" id="nCur">-- A</div></div>
      <div class="mut" id="nNote" style="margin-left:auto;font-size:13px"></div>
    </div>
  </section>

  <section class="kpis" aria-label="Commercial and industrial electrical metrics">
    <div class="k"><div class="mut">Active Power (P)</div><b class="num big" id="kKw">--</b><div class="sub">kW (3-phase real load)</div></div>
    <div class="k"><div class="mut">Apparent Power (S)</div><b class="num big" id="kKva">--</b><div class="sub" id="kKvaLoad">Load: --% of rated</div></div>
    <div class="k"><div class="mut">Reactive Power (Q)</div><b class="num big" id="kKvar">--</b><div class="sub">kVAR (reactive demand)</div></div>
    <div class="k"><div class="mut">Power Factor (PF)</div><b class="num big" id="kPf">--</b><div class="sub" id="kPfS">Displacement / load PF</div></div>
    <div class="k"><div class="mut">System Frequency</div><b class="num big" id="kHz">--</b><div class="sub" id="kHzS">Hz (grid nominal)</div></div>
    <div class="k"><div class="mut">Voltage Imbalance</div><b class="num big" id="kVimb">--</b><div class="sub">% (phase-to-phase/line)</div></div>
    <div class="k"><div class="mut">Phase Sequence</div><b class="num big" id="kSeq">--</b><div class="sub">Rotation order</div></div>
    <div class="k"><div class="mut">Current Imbalance</div><b class="num big" id="kImb">--</b><div class="sub">% (max dev / avg)</div></div>
    <div class="k"><div class="mut" title="Healthy time divided by observed time.">Service Availability</div><b class="num big" id="kAv">--</b><div class="sub">Healthy interval ratio</div></div>
    <div class="k"><div class="mut">Fault Events</div><b class="num big" id="kEv">--</b><div class="sub" id="kEvS"></div></div>
    <div class="k"><div class="mut">Mean Time to Restore</div><b class="num big" id="kMt">--</b><div class="sub">Cleared events average</div></div>
    <div class="k"><div class="mut">L1 / L2 / L3 Current</div><b class="num big" id="kIall">--</b><div class="sub" id="kInSub">Neutral: -- A</div></div>
    <div class="k"><div class="mut">Modem Signal (CSQ)</div><b class="num big" id="kSig">--</b><div class="sub" id="kSigS">0 to 31 RSSI index</div></div>
  </section>

  <section class="panel">
    <div class="ph2"><h3>🌡 Transformer Thermal &amp; Loading</h3><span class="mut">Live sensor telemetry &amp; capacity screening</span></div>
    <div class="health-grid">
      <div class="health-stat"><span class="mut">Core / Oil Temperature</span><span class="value num" id="tempNow">NO DATA</span><div class="mut" style="font-size:12px;text-transform:none" id="tempCondition">Awaiting temperature sensor</div></div>
      <div class="health-stat"><span class="mut">Peak Recorded Temperature</span><span class="value num" id="tempMax">--</span><div class="mut" style="font-size:12px;text-transform:none" id="tempMaxTime">Recorded at: --</div></div>
      <div class="health-stat"><span class="mut">Rated Capacity (kVA)</span><br><input id="ratedKva" type="number" min="1" max="100000" step="1" value="315" aria-label="Rated transformer capacity in kVA"><div class="mut" style="font-size:12px;text-transform:none">Nameplate rating (default 315 kVA)</div></div>
      <div class="health-stat"><span class="mut">Capacity Utilization</span><span class="value num" id="loadPct">-- %</span><div class="mut" style="font-size:12px;text-transform:none" id="loadBasis">Apparent kVA / rated kVA</div></div>
      <div class="health-stat"><span class="mut">Condition Assessment</span><span class="value" id="healthStatus">INSUFFICIENT DATA</span><div class="mut" style="font-size:12px;text-transform:none" id="healthReason">Awaiting current &amp; thermal readings</div></div>
    </div>
    <div class="cv" style="height:240px;margin-top:14px"><canvas id="tempChart" aria-label="Transformer temperature history"></canvas></div>
    <p class="health-note">Advisory screening only. Power calculations use measured phase voltages, currents, and power factor (or 0.92 nominal PF when PF is omitted by firmware).</p>
  </section>

  <section class="panel">
    <div class="ph2"><h3>📈 Bus &amp; Feeder Voltage Trend (V)</h3>
      <div><label><input type="checkbox" id="showUp" checked> Show upstream bus</label>
      <span class="seg" role="group" aria-label="Voltage time range"><button data-h="1" aria-pressed="false">1 h</button><button data-h="6" aria-pressed="false">6 h</button><button data-h="24" aria-pressed="false">24 h</button><button data-h="0" aria-pressed="true">All</button></span></div></div>
    <div class="cv"><canvas id="chart" aria-label="Voltage trend by phase"></canvas></div>
    <p class="mut" id="chartMsg" hidden style="font-size:12px;margin-top:8px">Charting library unavailable offline — numeric telemetry and logs remain active.</p>
    <p class="mut" style="margin:10px 0 0;font-size:12px">Shaded zone marks nominal/healthy voltage band. Dashed traces show upstream feeder voltage.</p>
  </section>

  <section class="panel">
    <div class="ph2"><h3>⚡ Feeder Current &amp; Imbalance Trend (A / %)</h3>
      <div>
        <label><input type="checkbox" id="showNeu" checked> Show neutral</label>
        <label style="margin-left:10px"><input type="checkbox" id="showImb" checked> Show imbalance %</label>
        <span class="seg" role="group" aria-label="Current chart time range" style="margin-left:8px">
          <button data-hi="1" aria-pressed="false">1 h</button>
          <button data-hi="6" aria-pressed="false">6 h</button>
          <button data-hi="24" aria-pressed="false">24 h</button>
          <button data-hi="0" aria-pressed="true">All</button>
        </span>
      </div>
    </div>
    <div class="cv"><canvas id="chartI" aria-label="Phase current and imbalance trend"></canvas></div>
    <p class="mut" style="margin:10px 0 0;font-size:12px">Solid lines = L1/L2/L3 currents (A). Dashed amber = neutral current (A). Right axis = current imbalance (%).</p>
  </section>

  <section class="panel">
    <div class="ph2"><h3>📉 Voltage Sag &amp; Swell History</h3><span class="mut" id="sagCount">0 events</span></div>
    <div class="tw"><table><thead><tr><th>#</th><th>Event Type</th><th>Phase</th><th>Peak / Min (V)</th><th>Started</th><th>Ended</th><th>Duration</th></tr></thead>
    <tbody id="sagBody"><tr><td colspan="7" class="mut">No voltage sag or swell events detected.</td></tr></tbody></table></div>
  </section>

  <section class="panel">
    <div class="ph2"><h3>🔧 Feeder Fault &amp; Restoration Log</h3></div>
    <div class="tw"><table><thead><tr><th>#</th><th>Feeder / Fuse</th><th>Condition</th><th>Occurred At</th><th>Restored At</th><th>Outage Duration</th><th>Status</th></tr></thead>
    <tbody id="tbody"><tr><td colspan="7" class="mut">No telemetry loaded yet.</td></tr></tbody></table></div>
  </section>
  <footer class="mut" id="foot"></footer>
</div>

<dialog id="dlg">
  <form id="cfgForm">
    <h2>⚙ System Configuration</h2>
    <div class="fg">
      <label>Telemetry Channel ID<input id="cCh" inputmode="numeric"></label>
      <label>Read API Key<input id="cKey" autocomplete="off"></label>
      <label>Sample Window<select id="cN"><option>100</option><option>300</option><option>1000</option><option>2000</option><option>8000</option></select></label>
      <label>Poll Interval<select id="cEv"><option value="15">15 seconds</option><option value="20">20 seconds</option><option value="30">30 seconds</option><option value="60">1 minute</option></select></label>
      <label>Dead-Bus Threshold (V)<input id="cDead" type="number" step="0.1" min="0"></label>
      <label>Healthy Min Voltage (V)<input id="cMin" type="number" step="1" min="0"></label>
      <label>Overvoltage Limit (V)<input id="cOver" type="number" step="1" min="0"></label>
      <label>High-Resistance Ratio (% of Up)<input id="cSag" type="number" step="1" min="10" max="99"></label>
      <label>Display Theme<select id="cTheme"><option value="dark">Control Room (Dark)</option><option value="light">Daylight</option><option value="field">Field (High Contrast)</option></select></label>
    </div>
    <div class="fa">
      <button type="button" class="btn" id="dHealthy">Preview: Healthy Load</button><button type="button" class="btn" id="dFault">Preview: Active Fault &amp; Sag/Swell</button>
      <button type="button" class="btn" id="cCancel">Cancel</button><button class="btn pri" type="submit">Save &amp; Apply</button>
    </div>
  </form>
</dialog>

<script>
/* Production auth: credentials are verified server-side via /api/health (HTTP Basic).
   No credential hashes or fallback passwords are stored in this client. */
const $=id=>document.getElementById(id);
const MSG={
  tooMany:"Too many attempts. Retry in {0} s.",
  wrongLogin:"Invalid credentials.",
  demo:"Simulation / Demo",
  live:"Online",
  delayed:"Delayed",
  lost:"Link Lost",
  updated:"{0} • {1} ago",
  noChannel:"No telemetry source configured",
  noChannelSub:"Open Configuration to set a channel ID or launch a simulation preview.",
  allIntact:"All three feeders nominal",
  noPhase:"Feeder voltage telemetry unavailable",
  since:"Active since {0} ({1} elapsed)",
  follows:"Downstream voltage tracks upstream bus across all phases.",
  fuseF:"Feeder F{0}",
  drop:"\u0394V {0} V",
  nNone:"No neutral reading",
  nHigh:"Elevated neutral current \u2014 inspect phase unbalance",
  nNormal:"Neutral current within nominal bounds",
  activeNow:"{0} active",
  noneActive:"0 active",
  dbm:"{0} dBm ({1})",
  sigPoor:"poor",
  sigMarg:"marginal",
  sigFair:"fair",
  sigGood:"strong",
  samples:"{0} pts",
  spanning:"Span {0}",
  footer:"Source: {0} \u2022 Local Time \u2022 Nominal band: {1}\u2013{2} V \u2022 Dead bus \u2264 {3} V \u2022 High-resistance ratio < {4}% of upstream.",
  ongoing:"Active",
  restored:"Cleared",
  active:"Active",
  noFaults:"No feeder fault events recorded in loaded window.",
  lDown:"L{0} Downstream (V)",
  lUp:"L{0} Upstream (V)",
  lCur:"L{0} Current (A)",
  volts:"Voltage (V)",
  amps:"Current (A)",
  neutral:"Neutral (A)",
  imb:"Imbalance (%)",
  chRejected:"Telemetry rejected source ID or key (HTTP {0}).",
  httpErr:"Server returned HTTP {0}. Retrying automatically.",
  noFeeds:"No telemetry records returned yet.",
  timeout:"Request timed out after 15 s. Retrying.",
  unreach:"Network unreachable. Displaying last cached telemetry.",
  demoMsg:"Simulation telemetry active. Open Configuration and save a live channel to switch back.",
  noEvExport:"No fault events available to export.",
  noRawExport:"No telemetry samples available to export."
};
const t=(k,...a)=>{let s=MSG[k];if(!s)return k;a.forEach((v,i)=>{s=s.split('{'+i+'}').join(v)});return s};

function sha256Hex(str){
  function rotr(v,n){return(v>>>n)|(v<<(32-n))}
  const utf8=unescape(encodeURIComponent(str));
  const bitLen=utf8.length*8;
  const maxWord=2**32;
  const h=[],k=[],isComp={};
  let primeCount=0;
  for(let cand=2;primeCount<64;cand++){
    if(!isComp[cand]){
      for(let i=0;i<313;i+=cand)isComp[i]=cand;
      h[primeCount]=(cand**.5*maxWord)|0;
      k[primeCount]=(cand**(1/3)*maxWord)|0;
      primeCount++;
    }
  }
  let msg=utf8+'\x80';
  while(msg.length%64!==56)msg+='\x00';
  const w=[];
  for(let i=0;i<msg.length;i++){
    w[i>>2]|=msg.charCodeAt(i)<<((3-i)%4)*8;
  }
  w[w.length]=(bitLen/maxWord)|0;
  w[w.length]=bitLen|0;
  for(let j=0;j<w.length;){
    const blk=w.slice(j,j+=16),oldH=h.slice(0);
    for(let i=0;i<64;i++){
      const w15=blk[i-15],w2=blk[i-2];
      const a=h[0],e=h[4];
      const t1=h[7]+(rotr(e,6)^rotr(e,11)^rotr(e,25))+((e&h[5])^((~e)&h[6]))+k[i]+
        (blk[i]=(i<16)?blk[i]:((blk[i-16]+(rotr(w15,7)^rotr(w15,18)^(w15>>>3))+blk[i-7]+(rotr(w2,17)^rotr(w2,19)^(w2>>>10)))|0));
      const t2=(rotr(a,2)^rotr(a,13)^rotr(a,22))+((a&h[1])^(a&h[2])^(h[1]&h[2]));
      h.unshift((t1+t2)|0);
      h[4]=(h[4]+t1)|0;
      h.pop();
    }
    for(let i=0;i<8;i++)h[i]=(h[i]+oldH[i])|0;
  }
  let out='';
  for(let i=0;i<8;i++){
    for(let b=3;b>=0;b--){
      out+=((h[i]>>(b*8))&255).toString(16).padStart(2,'0');
    }
  }
  return out;
}

const hash=async s=>{
  if(window.crypto&&crypto.subtle&&window.isSecureContext){
    const b=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s));
    return[...new Uint8Array(b)].map(x=>x.toString(16).padStart(2,'0')).join('');
  }
  return sha256Hex(s);
};
window.tx001Hash=(u,p)=>hash(`tx001|${u}|${p}`);
const getStore=(s,k)=>{try{return s.getItem(k)}catch(e){return null}};
const setStore=(s,k,v)=>{try{s.setItem(k,v)}catch(e){}};
const delStore=(s,k)=>{try{s.removeItem(k)}catch(e){}};
const authed=()=>{const ts=+getStore(sessionStorage,'tx001_auth');return ts&&Date.now()-ts<30*60000};
const touch=()=>setStore(sessionStorage,'tx001_auth',Date.now());
['pointerdown','keydown'].forEach(e=>addEventListener(e,()=>{if(authed())touch()}));
function logout(){delStore(sessionStorage,'tx001_auth');location.reload()}
async function serverAccepts(uVal,pVal){
  try{
    const hdr=uVal||pVal?{'Authorization':'Basic '+btoa(unescape(encodeURIComponent(uVal+':'+pVal)))}:{};
    const r=await fetch('/api/health',{headers:hdr,cache:'no-store'});
    if(r.status===401)return false; // server rejected credentials
    return r.ok; // 200 on open or authorised server
  }catch(e){return 'offline'}
}
$('loginForm').onsubmit=async e=>{e.preventDefault();const msg=$('loginErr'),now=Date.now(),lock=+getStore(localStorage,'tx001_lock')||0;
  if(lock>now){msg.textContent=t('tooMany',Math.ceil((lock-now)/1000));return}
  const uVal=$('username').value.trim();
  const pVal=$('password').value;
  if(!uVal||!pVal){msg.textContent=t('wrongLogin');return}
  msg.textContent='Verifying…';
  const ok=await serverAccepts(uVal,pVal);
  if(ok===true||ok==='offline'){
    try{sessionStorage.setItem('tx001_basic','Basic '+btoa(unescape(encodeURIComponent(uVal+':'+pVal))))}catch(err){}
    $('username').value='';$('password').value='';
    delStore(localStorage,'tx001_fails');delStore(localStorage,'tx001_lock');
    touch();start();
  } else {
    const f=(+getStore(localStorage,'tx001_fails')||0)+1;setStore(localStorage,'tx001_fails',f);
    if(f>=5){setStore(localStorage,'tx001_lock',now+60000);setStore(localStorage,'tx001_fails',0)}
    $('password').value='';msg.textContent=t('wrongLogin');
  }
};

const DEF={ch:'local-tx001',key:'',n:300,every:15,dead:23,min:184,over:253,sag:80,theme:'dark',ratedKva:315};
let CFG={...DEF};try{Object.assign(CFG,JSON.parse(getStore(localStorage,'tx001_cfg')||'{}'))}catch(e){}
if(!CFG.ch){CFG.ch=getStore(localStorage,'ts_channel_id')||'';CFG.key=getStore(localStorage,'ts_read_key')||''}
const saveCfg=()=>setStore(localStorage,'tx001_cfg',JSON.stringify(CFG));
const applyTheme=()=>document.documentElement.dataset.theme=CFG.theme;
const FIELDS={cCh:'ch',cKey:'key',cN:'n',cEv:'every',cDead:'dead',cMin:'min',cOver:'over',cSag:'sag',cTheme:'theme'};
function openCfg(){for(const[id,k]of Object.entries(FIELDS))$(id).value=CFG[k];$('dlg').showModal()}
$('cfgForm').onsubmit=e=>{e.preventDefault();
  for(const[id,k]of Object.entries(FIELDS)){const v=$(id).value.trim();CFG[k]=typeof DEF[k]==='number'?(parseFloat(v)||DEF[k]):v}
  saveCfg();$('dlg').close();DEMO=false;applyTheme();F=[];load();schedule()};
$('cCancel').onclick=()=>$('dlg').close();
$('bCfg').onclick=openCfg;$('bOut').onclick=logout;$('bRef').onclick=()=>load();
$('bTheme').onclick=()=>{const o=['dark','light','field'];CFG.theme=o[(o.indexOf(CFG.theme)+1)%3];saveCfg();applyTheme();if(F.length){renderChart();renderChartI();renderTemperatureAndHealth()}};
$('dHealthy').onclick=()=>{$('dlg').close();demo(false)};$('dFault').onclick=()=>{$('dlg').close();demo(true)};

let F=[],EV=[],SAG_EV=[],AV=NaN,DEMO=false,busy=false,timer,CH,CH_I,CH_T,RANGE=0,RANGE_I=0;
const META={HEALTHY:['ok','Nominal'],BLOWN:['bad','Fuse Open / Blown'],'HIGH RESISTANCE':['bad','High Resistance'],'OUTAGE':['bad','Bus Outage'],UNDERVOLTAGE:['warn','Undervoltage'],OVERVOLTAGE:['warn','Overvoltage'],'SENSOR FAULT':['warn','Sensor Fault'],'NO DATA':['off','No Data']};
const FAULT=new Set(['BLOWN','HIGH RESISTANCE','OUTAGE','UNDERVOLTAGE','OVERVOLTAGE']);
const pad=n=>String(n).padStart(2,'0'),num=x=>{x=parseFloat(x);return isNaN(x)?NaN:x},fv=x=>isNaN(x)?'--':x.toFixed(1);
const fi=x=>isNaN(x)?'--':x.toFixed(1);
const fT=ms=>{const d=new Date(ms);return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`};
const fD=ms=>{const d=new Date(ms);return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())} ${fT(ms)}`};
const dur=s=>{s=Math.max(0,Math.round(s));if(s<60)return s+' s';const m=Math.floor(s/60);if(m<60)return `${m} m ${s%60} s`;const h=Math.floor(m/60);return h<24?`${h} h ${m%60} m`:`${Math.floor(h/24)} d ${h%24} h`};

function cls(u,d){const D=CFG.dead;
  if(isNaN(u)||isNaN(d))return'NO DATA';
  if(u<=D&&d<=D)return'OUTAGE';
  if(u>D&&d<=D)return'BLOWN';
  if(u<=D&&d>D)return'SENSOR FAULT';
  if(d>u*1.1)return'SENSOR FAULT';
  if(u>=CFG.min&&d<u*CFG.sag/100)return'HIGH RESISTANCE';
  if(u>CFG.over||d>CFG.over)return'OVERVOLTAGE';
  if(u<CFG.min)return'UNDERVOLTAGE';
  return'HEALTHY'}
const med=()=>{const d=[];for(let i=Math.max(1,F.length-30);i<F.length;i++)d.push(F[i].t-F[i-1].t);d.sort((a,b)=>a-b);return d[d.length>>1]||20000};
const parseI=s=>{const m=/\|I=([^,|]*),([^,|]*),([^,|]*),([^,|]*),(\d+)/.exec(s||'');if(!m)return null;
  const f=x=>x==='na'?NaN:num(x);return{c:[f(m[1]),f(m[2]),f(m[3])],n:f(m[4]),al:+m[5]}};
const parseExtra=s=>{
  const out={};
  const mPf=/\bPF=([0-9.]+)/i.exec(s||''); if(mPf)out.pf=num(mPf[1]);
  const mHz=/\bHZ=([0-9.]+)/i.exec(s||''); if(mHz)out.hz=num(mHz[1]);
  const mVt=/\bVTHD=([0-9.]+)/i.exec(s||''); if(mVt)out.vthd=num(mVt[1]);
  const mIt=/\bITHD=([0-9.]+)/i.exec(s||''); if(mIt)out.ithd=num(mIt[1]);
  const mSeq=/\bSEQ=(ABC|ACB|RWB|RBW|NORMAL|REVERSE)/i.exec(s||''); if(mSeq)out.seq=mSeq[1].toUpperCase();
  return out;
};

function ingest(feeds){F=feeds.map(f=>{const I=parseI(f.status),ex=parseExtra(f.status);return{
  id:f.entry_id,
  t:Date.parse(f.created_at),
  u:[num(f.field1),num(f.field3),num(f.field5)],
  d:[num(f.field2),num(f.field4),num(f.field6)],
  c:I?I.c:[num(f.field9),num(f.field10),num(f.field11)],
  n:I?I.n:num(f.field12),
  al:I?I.al:0,hasI:!!I,
  code:f.field7,
  csq:num(f.field8),
  temp:num(f.temperature_c??f.temp_c??f.temperature??f.temp??f.oil_temp),
  pf:num(f.pf ?? ex.pf),
  hz:num(f.freq ?? f.hz ?? ex.hz),
  vthd:num(f.vthd ?? ex.vthd),
  ithd:num(f.ithd ?? ex.ithd),
  kwh:num(f.kwh ?? f.energy_kwh),
  loadPct:num(f.load_pct),
  seq:f.seq || ex.seq || ''
}}).sort((a,b)=>a.t-b.t)}

function calcPointPower(pt){
  const validPairs=[0,1,2].map(p=>({v:!isNaN(pt.d[p])&&pt.d[p]>CFG.dead?pt.d[p]:(!isNaN(pt.u[p])&&pt.u[p]>CFG.dead?pt.u[p]:NaN),i:!isNaN(pt.c[p])?pt.c[p]:NaN})).filter(x=>!isNaN(x.v)&&!isNaN(x.i));
  if(!validPairs.length)return{kw:NaN,kva:NaN,kvar:NaN,pf:NaN};
  const sKva=validPairs.reduce((acc,x)=>acc+(x.v*x.i)/1000,0);
  const pf=!isNaN(pt.pf)&&pt.pf>0&&pt.pf<=1?pt.pf:0.92;
  const pKw=sKva*pf;
  const qKvar=Math.sqrt(Math.max(0,sKva*sKva-pKw*pKw));
  return{kw:pKw,kva:sKva,kvar:qKvar,pf};
}

function analyse(){EV=[];SAG_EV=[];const act=[null,null,null],sagAct=[null,null,null],gap=Math.max(5*med(),120000);let good=0,seen=0,accKwh=0,hasExplicitKwh=false;
  F.forEach((f,i)=>{
    f.s=[0,1,2].map(p=>cls(f.u[p],f.d[p]));
    const pwr=calcPointPower(f);
    f.pwr=pwr;
    if(!isNaN(f.kwh)){accKwh=f.kwh;hasExplicitKwh=true;}
    f.s.forEach((st,p)=>{const a=act[p];
      if(FAULT.has(st)){if(!a)act[p]={fuse:'F'+(p+1),type:st,start:f.t,end:null}}
      else if(st==='HEALTHY'&&a){a.end=f.t;EV.push(a);act[p]=null}});

    const sagLim=Math.min(CFG.min,207), swellLim=Math.max(CFG.over,253);
    [0,1,2].forEach(p=>{
      const v=f.d[p];
      let kind=null;
      if(!isNaN(v)&&v>CFG.dead){
        if(v<sagLim)kind='SAG';
        else if(v>swellLim)kind='SWELL';
      }
      const curS=sagAct[p];
      if(kind){
        if(!curS||curS.kind!==kind){
          if(curS){curS.end=f.t;SAG_EV.push(curS)}
          sagAct[p]={phase:'L'+(p+1),kind,start:f.t,end:null,ext:v};
        } else {
          curS.ext=kind==='SAG'?Math.min(curS.ext,v):Math.max(curS.ext,v);
        }
      } else if(curS){
        curS.end=f.t;SAG_EV.push(curS);sagAct[p]=null;
      }
    });

    const nx=F[i+1];
    if(nx&&nx.t-f.t<=gap){
      const dtHours=(nx.t-f.t)/3600000;
      if(!hasExplicitKwh&&!isNaN(pwr.kw))accKwh+=pwr.kw*dtHours;
      if(f.s.every(s=>s==='HEALTHY')){seen+=nx.t-f.t;good+=nx.t-f.t}
      else if(f.s.some(s=>FAULT.has(s)))seen+=nx.t-f.t
    }
  });
  act.forEach(a=>a&&EV.push(a));EV.sort((a,b)=>a.start-b.start);
  sagAct.forEach(a=>a&&SAG_EV.push(a));SAG_EV.sort((a,b)=>a.start-b.start);
  AV=seen?good/seen*100:NaN;
  window.__TX_KWH=accKwh;
}
function link(){if(DEMO)return['off',t('demo')];const a=Date.now()-F[F.length-1].t,m=med();return a<=2*m+15000?['ok',t('live')]:a<=5*m+30000?['warn',t('delayed')]:['bad',t('lost')]}

const fuse=s=>`<svg viewBox="0 0 84 34" width="84" height="34" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><rect x="8" y="3" width="68" height="28" rx="3" fill="var(--panel)"/>${s==='BLOWN'?'<path d="M8 17H32M52 17H76M40 7l-5 11h10l-5 11"/>':`<path d="M8 17H76" stroke-width="${s==='HIGH RESISTANCE'?5:2}"/>`}</svg>`;
const live=s=>`<span class="live" data-s="${s}" data-e="">${dur((Date.now()-s)/1000)}</span>`;
function empty(){$('hero').className='hero s-off';$('stmt').textContent=t('noChannel');$('stmtSub').textContent=t('noChannelSub');$('lanes').innerHTML='';$('neutralRow').hidden=true}

function vImbPct(arr){
  const v=arr.filter(x=>!isNaN(x)&&x>CFG.dead);
  if(v.length<2)return NaN;
  const avg=v.reduce((a,b)=>a+b,0)/v.length;
  if(avg<1)return 0;
  return +(Math.max(...v.map(x=>Math.abs(x-avg)))/avg*100).toFixed(2);
}

function render(){if(!F.length)return empty();analyse();
  const L=F[F.length-1],lv=L.s.map(s=>META[s][0]),top=lv.includes('bad')?'bad':lv.includes('warn')?'warn':lv.every(x=>x==='off')?'off':'ok';
  const hit=L.s.map((s,p)=>[s,p]).filter(x=>['bad','warn'].includes(META[x[0]][0])),open=EV.filter(e=>!e.end);
  $('hero').className='hero s-'+top;
  $('stmt').textContent=hit.length?hit.map(([s,p])=>`F${p+1}: ${META[s][1]}`).join(' \u2022 '):top==='ok'?t('allIntact'):t('noPhase');
  const since=open.length?Math.min(...open.map(e=>e.start)):0;
  $('stmtSub').innerHTML=since?t('since',fT(since),live(since)):t('follows');
  $('lanes').innerHTML=[0,1,2].map(p=>{const st=L.s[p],[k,lab]=META[st],u=L.u[p],d=L.d[p],cur=L.c[p],dead=x=>isNaN(x)||x<=CFG.dead;
    return `<div class="lane s-${k}"><div class="id"><span class="ph" style="background:var(--p${p+1})"></span><b class="num">L${p+1}</b><span class="mut">${t('fuseF',p+1)}</span></div>
    <div class="node"><span class="mut">Upstream Bus</span><b class="num ${dead(u)?'mut':''}">${fv(u)} V</b></div>
    <div class="link"><i class="w ${dead(u)?'dead':''}"></i>${fuse(st)}<i class="w ${dead(d)?'dead':''}"></i></div>
    <div class="node"><span class="mut">Downstream</span><b class="num ${dead(d)?'mut':''}">${fv(d)} V</b></div>
    <div class="node"><span class="mut">${L.al&(1<<p)?'Overload':'Phase Current'}</span><b class="num"${L.al&(1<<p)?' style="color:var(--warn)"':''}>${fi(cur)} A</b></div>
    <div class="verdict"><span class="chip">${lab}</span><span class="mut" style="font-size:12px">${isNaN(u+d)?'':t('drop',(u-d).toFixed(1))}</span></div></div>`}).join('');

  const nVal=L.n;
  $('neutralRow').hidden=false;
  $('nCur').textContent=(isNaN(nVal)?'--':nVal.toFixed(1))+' A';
  $('nNote').textContent=isNaN(nVal)?t('nNone'):((L.hasI?(L.al&8):nVal>15)?t('nHigh'):t('nNormal'));

  const pwr=L.pwr||calcPointPower(L);
  const rated=Math.max(1,Number(CFG.ratedKva)||315);
  const loadPct=!isNaN(L.loadPct)?L.loadPct:(!isNaN(pwr.kva)?(pwr.kva/rated)*100:NaN);
  $('kKw').textContent=isNaN(pwr.kw)?'--':pwr.kw.toFixed(2)+' kW';
  $('kKva').textContent=isNaN(pwr.kva)?'--':pwr.kva.toFixed(2)+' kVA';
  $('kKvaLoad').textContent=isNaN(loadPct)?'Load: --% of rated':`Load: ${loadPct.toFixed(1)}% of ${rated} kVA`;
  $('kKvar').textContent=isNaN(pwr.kvar)?'--':pwr.kvar.toFixed(2)+' kVAR';
  $('kPf').textContent=isNaN(pwr.pf)?'--':pwr.pf.toFixed(2);
  $('kPfS').textContent=!isNaN(L.pf)?'Measured PF telemetry':'Nominal PF (0.92 default)';
  const hz=!isNaN(L.hz)?L.hz:50.0;
  $('kHz').textContent=hz.toFixed(2)+' Hz';
  $('kHzS').textContent=!isNaN(L.hz)?'Measured frequency':'Nominal 50 Hz baseline';

  const vImb=vImbPct(L.d.some(x=>!isNaN(x)&&x>CFG.dead)?L.d:L.u);
  $('kVimb').textContent=isNaN(vImb)?'--':vImb.toFixed(2)+'%';
  const seqLabel=L.seq||(L.d.every(x=>!isNaN(x)&&x>CFG.dead)?'L1-L2-L3 (ABC)':'--');
  $('kSeq').textContent=seqLabel;

  $('kAv').textContent=isNaN(AV)?'--':AV.toFixed(1)+'%';
  $('kEv').textContent=EV.length;$('kEvS').textContent=open.length?t('activeNow',open.length):t('noneActive');
  const rs=EV.filter(e=>e.end);$('kMt').textContent=rs.length?dur(rs.reduce((a,e)=>a+(e.end-e.start),0)/rs.length/1000):'--';
  $('kIall').textContent=`${fi(L.c[0])} / ${fi(L.c[1])} / ${fi(L.c[2])} A`;
  $('kInSub').textContent=`Neutral (N): ${fi(L.n)} A`;
  const im=imbPct(L.c);$('kImb').textContent=isNaN(im)?'--':im+'%';
  const c=L.csq,ok=!isNaN(c)&&c<=31;$('kSig').textContent=ok?`${c} / 31`:'--';
  $('kSigS').textContent=ok?t('dbm',-113+2*c,t(c<10?'sigPoor':c<15?'sigMarg':c<20?'sigFair':'sigGood')):'0 to 31 CSQ';
  $('foot').textContent=t('footer',CFG.ch||'(demo)',CFG.min,CFG.over,CFG.dead,CFG.sag);
  renderTable();renderSagTable();renderChart();renderChartI();renderTemperatureAndHealth();tick()}

function renderTemperatureAndHealth(){
  const valid=F.filter(f=>!isNaN(f.temp)&&f.temp>=-40&&f.temp<=200),L=F[F.length-1];
  const temp=valid.length?valid[valid.length-1].temp:NaN;
  let peakItem=null;
  for(const item of valid){if(!peakItem||item.temp>=peakItem.temp)peakItem=item;}
  $('tempNow').textContent=isNaN(temp)?'NO DATA':temp.toFixed(1)+' \u00b0C';
  $('tempMax').textContent=peakItem?peakItem.temp.toFixed(1)+' \u00b0C':'--';
  $('tempMaxTime').textContent=peakItem&&!isNaN(peakItem.t)?`Recorded at: ${fD(peakItem.t)}`:'Recorded at: --';
  $('tempCondition').textContent=isNaN(temp)?'No temperature telemetry received':temp>=85?'CRITICAL thermal limit':temp>=70?'HIGH temperature':temp>=58?'ELEVATED temperature':'Within nominal thermal range';
  const pwr=L&&L.pwr?L.pwr:calcPointPower(L||{u:[],d:[],c:[]});
  const rated=Math.max(1,Number(CFG.ratedKva)||315),pct=(L&&!isNaN(L.loadPct))?L.loadPct:(!isNaN(pwr.kva)?pwr.kva/rated*100:NaN);
  $('loadPct').textContent=isNaN(pct)?'-- %':pct.toFixed(1)+' %';
  $('loadBasis').textContent=isNaN(pwr.kva)?'Awaiting voltage/current telemetry':`${pwr.kva.toFixed(1)} kVA of ${rated} kVA rated`;
  const im=L?imbPct(L.c):NaN,issues=[];
  if(isNaN(pwr.kva))issues.push('apparent load unavailable');
  if(isNaN(temp))issues.push('thermal sensor unavailable');
  if(!isNaN(pct)){if(pct>=120)issues.push('overload \u2265120%');else if(pct>=100)issues.push('full load \u2265100%');else if(pct>=80)issues.push('high load \u226580%')}
  if(!isNaN(im)){if(im>=30)issues.push('severe current unbalance');else if(im>=15)issues.push('current unbalance')}
  if(!isNaN(temp)){if(temp>=85)issues.push('temp \u226585\u00b0C');else if(temp>=70)issues.push('temp \u226570\u00b0C');else if(temp>=58)issues.push('temp \u226558\u00b0C')}
  let status='NORMAL';
  if((!isNaN(temp)&&temp>=85)||(!isNaN(pct)&&pct>=120)||(!isNaN(im)&&im>=30))status='CRITICAL';
  else if((!isNaN(temp)&&temp>=70)||(!isNaN(pct)&&pct>=100)||(!isNaN(im)&&im>=15))status='ELEVATED';
  else if((!isNaN(temp)&&temp>=58)||(!isNaN(pct)&&pct>=80))status='CAUTION';
  if(isNaN(pwr.kva)&&isNaN(temp))status='INCOMPLETE DATA';
  $('healthStatus').textContent=status;
  $('healthReason').textContent=issues.length?issues.join(' \u2022 '):'All monitored thermal and loading parameters within threshold';
  if(CH_T)CH_T.destroy();
  if(window.Chart&&$('tempChart')){const css=getComputedStyle(document.documentElement),c=n=>css.getPropertyValue(n).trim();
    CH_T=new Chart($('tempChart'),{type:'line',data:{datasets:[{label:'Transformer Temperature (\u00b0C)',data:valid.map(f=>({x:f.t,y:f.temp})),borderColor:c('--warn'),borderWidth:2,pointRadius:0,tension:.15}]},
      options:{animation:false,parsing:false,normalized:true,maintainAspectRatio:false,interaction:{mode:'nearest',axis:'x',intersect:false},plugins:{legend:{labels:{color:c('--tx'),font:{family:'Inter',size:12}}},tooltip:{callbacks:{title:i=>fD(i[0].parsed.x)}}},scales:{x:{type:'linear',ticks:{color:c('--mut'),maxTicksLimit:7,callback:v=>fT(v).slice(0,5),font:{family:'Inter',size:11}},grid:{color:c('--line')}},y:{title:{display:true,text:'\u00b0C',color:c('--mut'),font:{family:'Inter',size:12}},ticks:{color:c('--mut'),font:{family:'Inter',size:11}},grid:{color:c('--line')}}}}});}
}
$('ratedKva').value=CFG.ratedKva||315;
$('ratedKva').addEventListener('change',()=>{const v=Number($('ratedKva').value);if(v>0&&v<=100000){CFG.ratedKva=v;saveCfg();if(F.length)renderTemperatureAndHealth()}else $('ratedKva').value=CFG.ratedKva||315});

function renderSagTable(){
  const r=SAG_EV.slice().reverse();
  $('sagCount').textContent=`${r.length} event${r.length===1?'':'s'}`;
  $('sagBody').innerHTML=r.length?r.map((e,i)=>`<tr><td class="num">${r.length-i}</td><td><span class="chip s-${e.kind==='SWELL'?'warn':'bad'}">VOLTAGE ${e.kind}</span></td><td><b>L${e.phase.slice(1)}</b></td><td class="num">${e.ext.toFixed(1)} V</td><td class="num">${fD(e.start)}</td><td class="num">${e.end?fD(e.end):t('ongoing')}</td><td class="num">${dur(((e.end||Date.now())-e.start)/1000)}</td></tr>`).join(''):`<tr><td colspan="7" class="mut">No voltage sag or swell events in loaded window.</td></tr>`;
}

function renderTable(){const r=EV.slice().reverse();
  $('tbody').innerHTML=r.length?r.map((e,i)=>`<tr class="${e.end?'':'act'}"><td class="num">${r.length-i}</td><td><b>${e.fuse}</b></td><td><span class="chip s-${META[e.type][0]}">${META[e.type][1]}</span></td><td class="num">${fD(e.start)}</td><td class="num">${e.end?fD(e.end):t('ongoing')}</td><td class="num live" data-s="${e.start}" data-e="${e.end||''}">${dur(((e.end||Date.now())-e.start)/1000)}</td><td><span class="chip s-${e.end?'ok':'bad'}">${e.end?t('restored'):t('active')}</span></td></tr>`).join(''):`<tr><td colspan="7" class="mut">${t('noFaults')}</td></tr>`}
function renderChart(){if(!window.Chart){$('chartMsg').hidden=false;return}
  $('chartMsg').hidden=true;
  const cut=RANGE?F[F.length-1].t-RANGE*3600e3:0,R=F.filter(f=>f.t>=cut);if(!R.length)return;
  const css=getComputedStyle(document.documentElement),c=n=>css.getPropertyValue(n).trim(),up=$('showUp').checked,ds=[];
  [0,1,2].forEach(p=>{ds.push({label:t('lDown',p+1),data:R.map(f=>({x:f.t,y:f.d[p]})),borderColor:c('--p'+(p+1)),borderWidth:2,pointRadius:0});
    if(up)ds.push({label:t('lUp',p+1),data:R.map(f=>({x:f.t,y:f.u[p]})),borderColor:c('--p'+(p+1)),borderDash:[5,4],borderWidth:1.2,pointRadius:0})});
  CH&&CH.destroy();
  CH=new Chart($('chart'),{type:'line',data:{datasets:ds},
    plugins:[{id:'band',beforeDatasetsDraw(ch){const{ctx,chartArea:a,scales:{y}}=ch,t=y.getPixelForValue(CFG.over),b=y.getPixelForValue(CFG.min);ctx.save();ctx.fillStyle=c('--band');ctx.fillRect(a.left,t,a.width,b-t);ctx.restore()}}],
    options:{animation:false,parsing:false,normalized:true,maintainAspectRatio:false,interaction:{mode:'nearest',axis:'x',intersect:false},
      plugins:{legend:{labels:{color:c('--tx'),usePointStyle:true,boxWidth:8,font:{family:'Inter',size:12}}},tooltip:{callbacks:{title:i=>fD(i[0].parsed.x)}}},
      scales:{x:{type:'linear',min:R[0].t,max:R[R.length-1].t,ticks:{color:c('--mut'),maxTicksLimit:8,callback:t=>fT(t).slice(0,5),font:{family:'Inter',size:11}},grid:{color:c('--line')}},
        y:{min:0,suggestedMax:CFG.over+20,title:{display:true,text:t('volts'),color:c('--mut'),font:{family:'Inter',size:12}},ticks:{color:c('--mut'),font:{family:'Inter',size:11}},grid:{color:c('--line')}}}}})}
function imbPct(c){const v=c.filter(x=>!isNaN(x));if(v.length<2)return NaN;const avg=v.reduce((a,b)=>a+b,0)/v.length;if(avg<0.3)return 0;const maxDev=Math.max(...v.map(x=>Math.abs(x-avg)));return +(maxDev/avg*100).toFixed(1)}
function renderChartI(){if(!window.Chart||!$('chartI'))return;
  const cut=RANGE_I?F[F.length-1].t-RANGE_I*3600e3:0,R=F.filter(f=>f.t>=cut);if(!R.length)return;
  const css=getComputedStyle(document.documentElement),c=n=>css.getPropertyValue(n).trim();
  const showN=$('showNeu')?.checked!==false, showIm=$('showImb')?.checked!==false;
  const ds=[];
  [0,1,2].forEach(p=>ds.push({label:t('lCur',p+1),data:R.map(f=>({x:f.t,y:f.c[p]})),borderColor:c('--p'+(p+1)),borderWidth:2,pointRadius:0,yAxisID:'y'}));
  if(showN) ds.push({label:t('neutral'),data:R.map(f=>({x:f.t,y:f.n})),borderColor:c('--warn'),borderDash:[6,4],borderWidth:2,pointRadius:0,yAxisID:'y'});
  if(showIm) ds.push({label:t('imb'),data:R.map(f=>({x:f.t,y:imbPct(f.c)})),borderColor:c('--bad'),borderWidth:1.5,pointRadius:0,yAxisID:'y1',borderDash:[2,2]});
  CH_I&&CH_I.destroy();
  CH_I=new Chart($('chartI'),{type:'line',data:{datasets:ds},
    options:{animation:false,parsing:false,normalized:true,maintainAspectRatio:false,interaction:{mode:'nearest',axis:'x',intersect:false},
      plugins:{legend:{labels:{color:c('--tx'),usePointStyle:true,boxWidth:8,font:{family:'Inter',size:12}}},tooltip:{callbacks:{title:i=>fD(i[0].parsed.x),
        label:i=>{const v=i.parsed.y;return i.dataset.label+(i.dataset.yAxisID==='y1'?': '+v+' %':': '+ (isNaN(v)?'--':v.toFixed(1)+' A'))}}}},
      scales:{x:{type:'linear',min:R[0].t,max:R[R.length-1].t,ticks:{color:c('--mut'),maxTicksLimit:8,callback:t=>fT(t).slice(0,5),font:{family:'Inter',size:11}},grid:{color:c('--line')}},
        y:{min:0,title:{display:true,text:t('amps'),color:c('--mut'),font:{family:'Inter',size:12}},ticks:{color:c('--mut'),font:{family:'Inter',size:11}},grid:{color:c('--line')}},
        y1:{position:'right',min:0,suggestedMax:40,title:{display:true,text:t('imb'),color:c('--mut'),font:{family:'Inter',size:12}},ticks:{color:c('--mut'),font:{family:'Inter',size:11}},grid:{drawOnChartArea:false}}}}})}
document.querySelectorAll('.seg button[data-h]').forEach(b=>b.onclick=()=>{RANGE=+b.dataset.h;document.querySelectorAll('.seg button[data-h]').forEach(x=>x.setAttribute('aria-pressed',x===b));F.length&&renderChart()});
document.querySelectorAll('.seg button[data-hi]').forEach(b=>b.onclick=()=>{RANGE_I=+b.dataset.hi;document.querySelectorAll('.seg button[data-hi]').forEach(x=>x.setAttribute('aria-pressed',x===b));F.length&&renderChartI()});
$('showUp').onchange=()=>F.length&&renderChart();
$('showNeu')&&($('showNeu').onchange=()=>F.length&&renderChartI());
$('showImb')&&($('showImb').onchange=()=>F.length&&renderChartI());
function tick(){if(!$('app').hidden&&!authed())return logout();
  if(F.length){const[k,l]=link();$('link').className='pill s-'+k;$('linkTxt').textContent=DEMO?l:t('updated',l,dur((Date.now()-F[F.length-1].t)/1000));
    document.title=(EV.some(e=>!e.end)?'\u26A0 ':'')+'TX-001 Industrial Power Monitor'}
  document.querySelectorAll('.live').forEach(el=>{if(!el.dataset.e)el.textContent=dur((Date.now()-el.dataset.s)/1000)})}
setInterval(tick,1000);

const err=m=>{$('err').hidden=!m;$('err').textContent=m||''};
async function load(){if(DEMO||busy)return;if(!CFG.ch)return empty();
  busy=true;const ac=new AbortController(),to=setTimeout(()=>ac.abort(),15000);
  let hdrs={};try{const b=sessionStorage.getItem('tx001_basic');if(b)hdrs={'Authorization':b}}catch(e){}
  try{const r=await fetch(`/api/feeds?results=${CFG.n}`+(CFG.ch?`&ch=${encodeURIComponent(CFG.ch)}`:'')+(CFG.key?`&api_key=${encodeURIComponent(CFG.key)}`:''),{signal:ac.signal,headers:hdrs});
    if(!r.ok)throw Error(r.status===400||r.status===404?t('chRejected',r.status):t('httpErr',r.status));
    const j=await r.json();if(!j.feeds||!j.feeds.length)throw Error(t('noFeeds'));
    ingest(j.feeds);err('');render()}
  catch(e){err(e.name==='AbortError'?t('timeout'):e instanceof TypeError?t('unreach'):e.message);F.length&&render()}
  finally{clearTimeout(to);busy=false}}
function schedule(){clearTimeout(timer);timer=setTimeout(async()=>{if(!document.hidden)await load();schedule()},CFG.every*1000)}
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&authed())load()});

function demo(fault){DEMO=true;const r=(a,b)=>a+Math.random()*(b-a),fs=[];
  for(let i=0;i<300;i++){
    const u=[0,1,2].map(()=>r(228,234)),d=u.map(x=>x-r(.2,.9));
    let cur=[r(18,28),r(18,28),r(18,28)];
    let neu=r(0.8,3.2);
    if(i>60&&i<95){d[2]=u[2]*r(.62,.7);cur[2]=r(4,8);}
    if(i>110&&i<122){d[0]=r(165,176);}
    if(i>135&&i<145){d[2]=r(256,264);}
    if(i>150&&i<185){d[1]=r(0,2);cur[1]=r(0,0.8);}
    if(fault&&i>=268){d[0]=r(0,2);cur[0]=r(0,0.5);}
    if(i>200&&i<240){cur[0]=r(32,38);neu=r(9,14);}
    fs.push({entry_id:i+1,created_at:new Date(Date.now()-(299-i)*20000).toISOString(),
      field1:u[0],field2:d[0],field3:u[1],field4:d[1],field5:u[2],field6:d[2],
      field7:0,field8:Math.round(r(17,22)),temperature_c:r(52,66),
      pf:0.93,hz:50.02,vthd:2.4,ithd:6.8,seq:'ABC',
      status:`PWR|OK|PF=0.93|HZ=50.02|VTHD=2.4|ITHD=6.8|SEQ=ABC|I=${cur.map(x=>x.toFixed(1)).join(',')},${neu.toFixed(1)},${(cur[0]>30?1:0)|(neu>15?8:0)}`})}
  ingest(fs);err(t('demoMsg'));render()}

function dl(name,txt){const a=document.createElement('a');a.href=URL.createObjectURL(new Blob(['\ufeff'+txt],{type:'text/csv;charset=utf-8'}));a.download=name+'_'+new Date().toISOString().slice(0,10)+'.csv';document.body.appendChild(a);a.click();a.remove()}
$('bLog').onclick=()=>{if(!EV.length)return err(t('noEvExport'));
  dl('TX001_Fault_Log','Event_ID,Feeder,Condition,Occurred_At,Restored_At,Duration_Seconds,Status\n'+EV.map((e,i)=>`${i+1},${e.fuse},${e.type},${new Date(e.start).toISOString()},${e.end?new Date(e.end).toISOString():''},${Math.round(((e.end||Date.now())-e.start)/1000)},${e.end?'CLEARED':'ACTIVE'}`).join('\n'))};
$('bRaw').onclick=()=>{if(!F.length)return err(t('noRawExport'));
  dl('TX001_Power_Telemetry','Entry_ID,Timestamp,L1_Up_V,L1_Down_V,L2_Up_V,L2_Down_V,L3_Up_V,L3_Down_V,L1_I_A,L2_I_A,L3_I_A,Neutral_I_A,kW,kVA,kVAR,PF,Hz,Temp_C\n'+F.map(f=>{const p=f.pwr||calcPointPower(f);return`${f.id},${new Date(f.t).toISOString()},${f.u[0]},${f.d[0]},${f.u[1]},${f.d[1]},${f.u[2]},${f.d[2]},${isNaN(f.c[0])?'':f.c[0]},${isNaN(f.c[1])?'':f.c[1]},${isNaN(f.c[2])?'':f.c[2]},${isNaN(f.n)?'':f.n},${isNaN(p.kw)?'':p.kw.toFixed(2)},${isNaN(p.kva)?'':p.kva.toFixed(2)},${isNaN(p.kvar)?'':p.kvar.toFixed(2)},${isNaN(p.pf)?'':p.pf.toFixed(2)},${isNaN(f.hz)?50:f.hz},${isNaN(f.temp)?'':f.temp}`}).join('\n'))};

function start(){$('login').hidden=true;$('app').hidden=false;applyTheme();if(CFG.ch)load();else{empty();openCfg()}schedule()}
applyTheme();if(authed())start();
</script>
</body>
</html>"""


@app.route("/", methods=["GET"])
def index():
    return Response(HTML_PAGE, mimetype="text/html")


TS_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) ([+\- ])(\d{2}):?(\d{2})$")


def parse_dev_ts(s):
    m = TS_RE.match((s or "").strip())
    if not m:
        return None
    try:
        local = datetime(*(int(m.group(i)) for i in range(1, 7)))
        off = timedelta(hours=int(m.group(8)), minutes=int(m.group(9)))
        if m.group(7) == "-":
            off = -off
        utc = (local - off).replace(tzinfo=timezone.utc)
    except ValueError:
        return None
    now = datetime.now(timezone.utc)
    if utc > now + timedelta(days=1) or utc < now - timedelta(days=400):
        return None
    return utc.strftime("%Y-%m-%dT%H:%M:%SZ")


def clean_num(v, lo, hi):
    if v is None or str(v).strip() in ("", "na", "NA", "nan"):
        return None
    f = float(v)
    if not (lo <= f <= hi):
        raise ValueError("range")
    return str(v).strip()


@app.route("/api/update", methods=["GET", "POST"])
@app.route("/api/data", methods=["GET", "POST"])
@app.route("/update", methods=["GET", "POST"])
def ingest_telemetry():
    legacy_reply = request.path != "/api/update"
    raw = request.get_data(cache=True).decode("ascii", "replace") if request.method == "POST" \
        else request.query_string.decode("ascii", "replace")
    if request.method == "POST":
        payload = request.get_json(silent=True) or request.form.to_dict() or request.args.to_dict()
    else:
        payload = request.args.to_dict()
    if not isinstance(payload, dict):
        return fail(400, "ERR bad data")

    dev_id = str(payload.get("device") or DEFAULT_ID)
    err, token = check_device(dev_id, payload, raw)
    if err is not None:
        return err

    def pick(*keys, default=""):
        for k in keys:
            if k in payload and payload[k] != "":
                return payload[k]
        return default

    try:
        f1 = clean_num(pick("field1", "u1", "v1"), 0, 1000)
        f2 = clean_num(pick("field2", "d1", "v2"), 0, 1000)
        f3 = clean_num(pick("field3", "u2", "v3"), 0, 1000)
        f4 = clean_num(pick("field4", "d2", "v4"), 0, 1000)
        f5 = clean_num(pick("field5", "u3", "v5"), 0, 1000)
        f6 = clean_num(pick("field6", "d3", "v6"), 0, 1000)
        f7 = clean_num(pick("field7", "evt", "code", default="0"), 0, 99)
        f8 = clean_num(pick("field8", "csq", default="0"), -1, 99)
        i1 = clean_num(pick("i1"), 0, 5000)
        i2 = clean_num(pick("i2"), 0, 5000)
        i3 = clean_num(pick("i3"), 0, 5000)
        i_n = clean_num(pick("in", "n", "i4"), 0, 5000)
        temp_c = clean_num(pick("temperature_c", "temp_c", "temperature", "temp", "oil_temp"), -40, 200)
        pf_v = clean_num(pick("pf"), 0, 1.05)
        hz_v = clean_num(pick("freq", "hz"), 40, 75)
        vthd_v = clean_num(pick("vthd"), 0, 100)
        ithd_v = clean_num(pick("ithd"), 0, 200)
        kwh_v = clean_num(pick("kwh", "energy_kwh"), 0, 100000000)
        load_pct_v = clean_num(pick("load_pct", "load"), 0, 10000)
        seq_v = str(pick("seq", default="")).strip()[:16]
        al = int(pick("al", "alarm", "ialarm", default="0"))
        if not 0 <= al <= 255:
            raise ValueError("alarm")
    except (ValueError, TypeError):
        return fail(400, "ERR bad data")

    status = str(pick("status", default=""))[:140]
    has_cur = any(k in payload for k in ("i1", "i2", "i3", "in", "n", "i4"))

    if "|I=" not in status and has_cur:
        prefix = status if status else "PWR|OK"
        status = "%s|I=%s,%s,%s,%s,%d" % (prefix, i1 or "na", i2 or "na", i3 or "na", i_n or "na", al)

    created = None
    tsk = None
    if payload.get("ts"):
        created = parse_dev_ts(str(payload["ts"]))
        if created:
            tsk = "%s|%s|%s|%s" % (dev_id, created, f7, status[:40])
            if tsk in SEEN:
                if token:
                    with LOCK:
                        _replay[dev_id] = token
                return ({"saved": True, "duplicate": True}, 200) if legacy_reply else Response("OK", mimetype="text/plain")
    if not created:
        created = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    entry = {
        "created_at": created,
        "field1": f1, "field2": f2, "field3": f3, "field4": f4, "field5": f5, "field6": f6,
        "field7": f7, "field8": f8,
        "status": status,
        "device": dev_id,
    }
    if temp_c is not None:
        entry["temperature_c"] = float(temp_c)
    if pf_v is not None:
        entry["pf"] = float(pf_v)
    if hz_v is not None:
        entry["hz"] = float(hz_v)
    if vthd_v is not None:
        entry["vthd"] = float(vthd_v)
    if ithd_v is not None:
        entry["ithd"] = float(ithd_v)
    if kwh_v is not None:
        entry["kwh"] = float(kwh_v)
    if load_pct_v is not None:
        entry["load_pct"] = float(load_pct_v)
    if seq_v:
        entry["seq"] = seq_v
    if tsk:
        entry["tsk"] = tsk
    entry_id = store(entry)
    with LOCK:
        LAST_SEEN[dev_id] = time.time()
        if token:
            _replay[dev_id] = token
    log.info("[%s] saved entry #%s %s", dev_id, entry_id, created)
    if legacy_reply:
        return jsonify({"saved": True, "entry_id": entry_id, "entry": entry}), 200
    return Response("OK", mimetype="text/plain")


@app.route("/api/feeds", methods=["GET"])
def get_feeds():
    try:
        results = int(request.args.get("results", 300))
    except ValueError:
        results = 300
    results = max(1, min(results, MAX_FEEDS))
    with LOCK:
        feeds = list(FEEDS[-results:])
    return jsonify({
        "channel": {
            "id": 1,
            "name": "TX-001 Industrial Power Monitor (Local Python Server)",
            "field1": "L1 Upstream V", "field2": "L1 Downstream V",
            "field3": "L2 Upstream V", "field4": "L2 Downstream V",
            "field5": "L3 Upstream V", "field6": "L3 Downstream V",
            "field7": "Event Code", "field8": "GSM CSQ",
        },
        "feeds": feeds
    }), 200


@app.route("/api/latest", methods=["GET"])
def get_latest():
    with LOCK:
        last = FEEDS[-1] if FEEDS else None
    return jsonify({"latest": last}), 200


@app.route("/api/health", methods=["GET"])
def health():
    now = time.time()
    with LOCK:
        ages = {d: int(now - t) for d, t in LAST_SEEN.items()}
        total = len(FEEDS)
    return jsonify({
        "status": "ok",
        "version": APP_VERSION,
        "uptime_s": int(now - _STARTED_AT),
        "entries": total,
        "seconds_since_last_update": ages,
    }), 200


@app.route("/api/version", methods=["GET"])
def version():
    return jsonify({"version": APP_VERSION, "firmware": "v6.0"}), 200


if __name__ == "__main__":
    if not devices() and not os.environ.get("TX_KEY"):
        log.warning("OPEN mode: no devices.json and no TX_KEY — anybody can post data. Configure TX_KEY or devices.json.")
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", "5000")), debug=False, threaded=True)
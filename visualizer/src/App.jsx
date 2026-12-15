import React, { useEffect, useRef, useState, memo } from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence } from 'framer-motion';
import {
  Activity, GitBranch, Server, Zap, Users, Brain, Sparkles, Router, Database,
  ShieldCheck, Lock, RotateCcw, Plus, Minus, ArrowRight, Repeat, Scale, Gauge,
  AlertTriangle, Copy, Pause, Play, CheckCircle2,
} from 'lucide-react';
import {
  MODES, MODE_MAP, PRESETS, SPEEDS, RPS_SCALE, QUEUE_JAM,
  createSim, step, sendDuplicate, crashServer, setMode, setIntensity, setSpeed, resetCounters,
  addServer, removeServer, curStats, inflightOf, busyOf, capacityRps, avgLatencyMs,
  clamp, trafficRegime, topCapacityServer,
} from './sim.js';

// =============================================================================================
// Layout (responsive pixel coordinates inside 100vh stage, zero overlap)
// =============================================================================================
const CLIENT_W = 160, CLIENT_H = 138;
const GW_W = 286, GW_H = 178;
const AI_W = 256, AI_H = 68;
const INFRA_H = 114;
const TABLE_W = 372;

function computeLayout(W, H, servers) {
  const srvW = clamp(W * 0.23, 256, 298);
  const srvX = W - srvW / 2 - 12;
  const srvLeft = srvX - srvW / 2;

  const client = {
    x: Math.max(CLIENT_W / 2 + 12, W * 0.078),
    y: Math.max(CLIENT_H / 2 + 12, H * 0.30),
    w: CLIENT_W,
    h: CLIENT_H,
  };

  // 3 Separate Connected Nodes (Redis Lock, PostgreSQL Ledger, Auto-Reconciler) at Bottom-Right
  const tableRight = 12 + TABLE_W;
  const availSpan = Math.max(410, srvLeft - tableRight - 22);
  const nodeGap = 24;
  const nodeW = clamp((availSpan - nodeGap * 2) / 3, 122, 174);
  const totalInfraW = nodeW * 3 + nodeGap * 2;
  const infraStartX = tableRight + Math.max(10, (srvLeft - tableRight - totalInfraW) / 2);
  const infraY = H - INFRA_H / 2 - 10;

  const redis = { x: infraStartX + nodeW / 2, y: infraY, w: nodeW, h: INFRA_H };
  const pg = { x: infraStartX + nodeW + nodeGap + nodeW / 2, y: infraY, w: nodeW, h: INFRA_H };
  const reconciler = { x: infraStartX + (nodeW + nodeGap) * 2 + nodeW / 2, y: infraY, w: nodeW, h: INFRA_H };

  // Center AI & Gateway cleanly above the 3 infrastructure nodes
  const gwX = clamp((client.x + CLIENT_W / 2 + srvLeft) / 2 - 12, client.x + CLIENT_W / 2 + 64 + GW_W / 2, srvLeft - 88 - GW_W / 2);
  const ai = { x: gwX, y: AI_H / 2 + 8, w: AI_W, h: AI_H };

  const aiBot = ai.y + AI_H / 2;
  const infraTop = infraY - INFRA_H / 2;
  const gwY = clamp((aiBot + infraTop) / 2 + 4, aiBot + 48 + GW_H / 2, Math.max(aiBot + 48 + GW_H / 2, infraTop - 28 - GW_H / 2));
  const gw = { x: gwX, y: gwY, w: GW_W, h: GW_H };

  const n = servers.length;
  const gap = 8;
  const avail = H - 20;
  const h = Math.min(138, (avail - gap * (n - 1)) / n);
  const total = n * h + (n - 1) * gap;
  const start = 10 + (avail - total) / 2;
  const srv = {};
  servers.forEach((s, i) => {
    srv[s.id] = { x: srvX, y: start + i * (h + gap) + h / 2, w: srvW, h };
  });

  return { W, H, client, ai, gw, redis, pg, reconciler, servers: srv };
}

const bez = (p, t) => {
  const u = 1 - t;
  return {
    x: u * u * u * p[0].x + 3 * u * u * t * p[1].x + 3 * u * t * t * p[2].x + t * t * t * p[3].x,
    y: u * u * u * p[0].y + 3 * u * u * t * p[1].y + 3 * u * t * t * p[2].y + t * t * t * p[3].y,
  };
};
function srvCurve(L, sid) {
  const s = L.servers[sid];
  if (!s) return null;
  const a = { x: L.gw.x + L.gw.w / 2, y: L.gw.y };
  const b = { x: s.x - s.w / 2 - 4, y: s.y };
  const mx = (a.x + b.x) / 2;
  return [a, { x: mx, y: a.y }, { x: mx, y: b.y }, b];
}
function drainCurve(L, fromId, toId) {
  const aS = L.servers[fromId];
  const bS = L.servers[toId];
  if (!aS || !bS) return null;
  const a = { x: aS.x - aS.w / 2, y: aS.y };
  const b = { x: bS.x - bS.w / 2, y: bS.y };
  const cx = Math.min(a.x, b.x) - 54;
  return [a, { x: cx, y: a.y }, { x: cx, y: b.y }, b];
}
const curveD = (c) => `M ${c[0].x} ${c[0].y} C ${c[1].x} ${c[1].y}, ${c[2].x} ${c[2].y}, ${c[3].x} ${c[3].y}`;

function infraAnchor(L, nodeId, targetId) {
  if (nodeId === 'gw') {
    if (targetId === 'redis') return { x: L.gw.x - 42, y: L.gw.y + L.gw.h / 2 };
    if (targetId === 'pg') return { x: L.gw.x + 42, y: L.gw.y + L.gw.h / 2 };
    return { x: L.gw.x, y: L.gw.y + L.gw.h / 2 };
  }
  if (nodeId === 'redis') return { x: L.redis.x, y: L.redis.y - L.redis.h / 2 };
  if (nodeId === 'pg') {
    if (targetId === 'reconciler') return { x: L.pg.x + L.pg.w / 2, y: L.pg.y };
    if (targetId === 'gw') return { x: L.pg.x, y: L.pg.y - L.pg.h / 2 };
    return { x: L.pg.x + 18, y: L.pg.y - L.pg.h / 2 };
  }
  if (nodeId === 'reconciler') return { x: L.reconciler.x - L.reconciler.w / 2, y: L.reconciler.y };
  const s = L.servers[nodeId];
  if (s) return { x: s.x - s.w / 2, y: s.y + 18 };
  return { x: L.gw.x, y: L.gw.y };
}

function burstIntensityLabel(alpha) {
  if (alpha >= 0.75) return `${alpha.toFixed(2)} (High Surge)`;
  if (alpha >= 0.2) return `${alpha.toFixed(2)} (Rising)`;
  return `${alpha.toFixed(2)} (Calm)`;
}

// =============================================================================================
// PORTAL TOOLTIP (z-index: 9999, viewport-clamped, never clipped)
// =============================================================================================
function Tip({ title, lines = [], side = 'top', children, className = '', widthPx = 264 }) {
  const triggerRef = useRef(null);
  const [coords, setCoords] = useState(null);

  const openTip = () => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const estH = 40 + lines.length * 24;
    const pad = 12;
    let x, y;

    if (side === 'right') {
      x = rect.right + 10;
      y = rect.top + rect.height / 2 - estH / 2;
      if (x + widthPx > window.innerWidth - pad) x = rect.left - widthPx - 10;
    } else if (side === 'left') {
      x = rect.left - widthPx - 10;
      y = rect.top + rect.height / 2 - estH / 2;
      if (x < pad) x = rect.right + 10;
    } else if (side === 'bottom') {
      x = rect.left + rect.width / 2 - widthPx / 2;
      y = rect.bottom + 10;
      if (y + estH > window.innerHeight - pad) y = rect.top - estH - 10;
    } else {
      x = rect.left + rect.width / 2 - widthPx / 2;
      y = rect.top - estH - 10;
      if (y < pad) y = rect.bottom + 10;
    }

    x = clamp(x, pad, window.innerWidth - widthPx - pad);
    y = clamp(y, pad, window.innerHeight - estH - pad);
    setCoords({ left: x, top: y });
  };

  return (
    <div ref={triggerRef} className={className} onMouseEnter={openTip} onMouseLeave={() => setCoords(null)}>
      {children}
      {typeof document !== 'undefined' &&
        createPortal(
          <AnimatePresence>
            {coords && (
              <motion.div
                initial={{ opacity: 0, scale: 0.96, y: 3 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.96, y: 3 }}
                transition={{ duration: 0.14 }}
                style={{ position: 'fixed', left: coords.left, top: coords.top, width: widthPx, zIndex: 9999 }}
                className="pointer-events-none rounded-xl border border-slate-700 bg-slate-900 p-3 text-left text-white shadow-xl"
              >
                <div className="mb-1 text-[12px] font-bold text-blue-300">{title}</div>
                {lines.map((l, i) => (
                  <div
                    key={i}
                    className={`text-[11px] leading-snug ${i === 0 ? 'text-slate-200' : 'mt-1.5 rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10.5px] text-slate-200'}`}
                  >
                    {l}
                  </div>
                ))}
              </motion.div>
            )}
          </AnimatePresence>,
          document.body
        )}
    </div>
  );
}

// =============================================================================================
// PACKETS, INFRASTRUCTURE PULSES (GW<->Redis, GW->PG, Server->PG, Reconciler<->PG) & TAGS
// =============================================================================================
const PacketLayer = memo(function PacketLayer({ sim, layoutRef, registerRef }) {
  const [, setFrame] = useState(0);
  useEffect(() => {
    registerRef.current = () => setFrame((f) => (f + 1) % 1000000);
    return () => (registerRef.current = null);
  }, [registerRef]);

  const L = layoutRef.current;
  if (!L) return null;

  const aiFrom = { x: L.ai.x, y: L.ai.y + L.ai.h / 2 + 4 };
  const aiTo = { x: L.gw.x, y: L.gw.y - L.gw.h / 2 - 8 };
  const cOut = { x: L.client.x + L.client.w / 2, y: L.client.y };
  const gIn = { x: L.gw.x - L.gw.w / 2 - 4, y: L.gw.y };

  const tonePalette = {
    blue: { stroke: '#2563eb', bg: '#eff6ff', text: '#1d4ed8' },
    amber: { stroke: '#d97706', bg: '#fffbeb', text: '#92400e' },
    emerald: { stroke: '#059669', bg: '#ecfdf5', text: '#065f46' },
    rose: { stroke: '#dc2626', bg: '#fef2f2', text: '#991b1b' },
  };

  return (
    <svg className="pointer-events-none absolute inset-0 z-[15]" width={L.W} height={L.H}>
      {/* Rectangular XGBoost Forecast Control Tags on Vertical Beam */}
      {sim.signals.map((sg) => {
        const y = aiFrom.y + (aiTo.y - aiFrom.y) * sg.t;
        const x = aiFrom.x;
        const isSurge = sg.tone === 'surge';
        const isRising = sg.tone === 'rising';
        const stroke = isSurge ? '#dc2626' : isRising ? '#d97706' : '#059669';
        const fill = isSurge ? '#fef2f2' : isRising ? '#fffbeb' : '#ecfdf5';
        const textCol = isSurge ? '#991b1b' : isRising ? '#92400e' : '#065f46';
        const tagW = Math.min(310, Math.max(200, sg.text.length * 6.2 + 22));
        const opacity = sg.t < 0.1 ? sg.t * 10 : sg.t > 0.85 ? (1 - sg.t) / 0.15 : 1;
        return (
          <g key={sg.id} opacity={opacity}>
            <rect x={x - tagW / 2} y={y - 10} width={tagW} height={20} rx={5} fill={fill} stroke={stroke} strokeWidth={1.3} />
            <text x={x} y={y + 3.5} textAnchor="middle" fontSize={9.5} fontWeight={700} fill={textCol} fontFamily="ui-monospace, Menlo, monospace">
              {sg.text}
            </text>
          </g>
        );
      })}

      {/* Infrastructure Pulses: GW <-> Redis, GW -> PG, Server -> PG, Reconciler <-> PG */}
      {sim.infraPulses.map((pl) => {
        const a = infraAnchor(L, pl.from, pl.to);
        const b = infraAnchor(L, pl.to, pl.from);
        const x = a.x + (b.x - a.x) * pl.t;
        const y = a.y + (b.y - a.y) * pl.t;
        const pal = tonePalette[pl.tone] || tonePalette.blue;
        const pw = Math.max(66, pl.label.length * 5.8 + 14);
        return (
          <g key={pl.id}>
            <circle cx={x} cy={y} r={5.5} fill={pal.stroke} stroke="#ffffff" strokeWidth={1.5} />
            <rect x={x - pw / 2} y={y - 22} width={pw} height={16} rx={4} fill={pal.bg} stroke={pal.stroke} strokeWidth={1.2} />
            <text x={x} y={y - 11} textAnchor="middle" fontSize={9} fontWeight={800} fill={pal.text} fontFamily="ui-monospace, Menlo, monospace">
              {pl.label}
            </text>
          </g>
        );
      })}

      {/* Request Orbs (Client -> GW -> Server, or Server -> Server drain) */}
      {sim.packets.map((p) => {
        let pos;
        if (p.phase === 'toGw') {
          pos = { x: cOut.x + (gIn.x - cOut.x) * p.t, y: cOut.y + (gIn.y - cOut.y) * p.t };
        } else if (p.phase === 'srvToSrv') {
          const c = drainCurve(L, p.fromServerId, p.serverId);
          if (!c) return null;
          pos = bez(c, Math.min(1, p.t));
        } else {
          const c = srvCurve(L, p.serverId);
          if (!c) return null;
          pos = bez(c, Math.min(1, p.t));
        }

        const isRetry = p.kind === 'retry';
        const isDup = p.kind === 'duplicate';
        const isSurge = p.kind === 'surge';
        const isDrain = p.kind === 'drain';
        const r = p.orbRadius || 5.8;

        const col = isDup || isRetry ? '#d97706' : isDrain ? '#059669' : isSurge ? '#dc2626' : '#2563eb';
        const halo = isDup || isRetry ? 'rgba(217,119,6,0.22)' : isDrain ? 'rgba(5,150,105,0.22)' : isSurge ? 'rgba(220,38,38,0.2)' : 'rgba(37,99,235,0.18)';

        const pillLabel = isSurge ? 'Surge Batch' : isDup ? `DUP ${p.key}` : isRetry ? `RETRY ${p.key}` : p.badgeText;

        return (
          <g key={p.id}>
            <circle cx={pos.x} cy={pos.y} r={r + (isSurge ? 7 : 5)} fill={halo} />
            <circle cx={pos.x} cy={pos.y} r={r} fill={col} stroke="#ffffff" strokeWidth={1.6} />
            {pillLabel && (
              <g>
                {(() => {
                  const pw = Math.max(40, pillLabel.length * 6 + 12);
                  return (
                    <>
                      <rect x={pos.x - pw / 2} y={pos.y - r - 20} width={pw} height={16} rx={4} fill="#ffffff" stroke={col} strokeWidth={1.2} />
                      <text x={pos.x} y={pos.y - r - 9} textAnchor="middle" fontSize={9.5} fontWeight={700} fill={col} fontFamily="ui-monospace, Menlo, monospace">
                        {pillLabel}
                      </text>
                    </>
                  );
                })()}
              </g>
            )}
          </g>
        );
      })}

      {/* Event Pings on Servers */}
      {sim.pings.map((p) => {
        const s = L.servers[p.serverId];
        if (!s) return null;
        const x = s.x - s.w / 2;
        const y = s.y;
        const a = 1 - p.t;
        if (p.kind === 'done') {
          return <circle key={p.id} cx={x + 6} cy={y} r={4 + p.t * 14} fill="none" stroke="#059669" strokeOpacity={a * 0.7} strokeWidth={1.8} />;
        }
        const map = {
          crash: { c: '#dc2626', bg: '#fef2f2', label: 'SERVER CRASHED ✕' },
          dup: { c: '#dc2626', bg: '#fef2f2', label: 'DUPLICATE BOOKING!' },
        }[p.kind];
        if (!map) return null;
        return (
          <g key={p.id} opacity={a}>
            <circle cx={x} cy={y} r={6 + p.t * 28} fill="none" stroke={map.c} strokeWidth={2.2} />
            <rect x={x - 166} y={y - 12 - p.t * 14} width={156} height={20} rx={6} fill={map.bg} stroke={map.c} strokeWidth={1.3} />
            <text x={x - 88} y={y + 1.5 - p.t * 14} textAnchor="middle" fontSize={9.5} fontWeight={800} fill={map.c} fontFamily="ui-monospace, Menlo, monospace">
              {map.label}
            </text>
          </g>
        );
      })}
    </svg>
  );
});

function Chip({ children, tone = 'slate', className = '' }) {
  const tones = {
    slate: 'border-slate-200 bg-slate-100 text-slate-700',
    blue: 'border-blue-200 bg-blue-50 text-blue-700',
    emerald: 'border-emerald-200 bg-emerald-50 text-emerald-700',
    amber: 'border-amber-200 bg-amber-50 text-amber-800',
    rose: 'border-rose-200 bg-rose-50 text-rose-700',
  };
  return (
    <span className={`inline-flex items-center gap-1 whitespace-nowrap rounded-md border px-1.5 py-0.5 text-[10.5px] font-semibold ${tones[tone]} ${className}`}>
      {children}
    </span>
  );
}

// =============================================================================================
// TOP CONTROL BAR
// =============================================================================================
function ControlBar({ sim, onIntensity, onMode, onAdd, onRemove, onDuplicate, onCrash }) {
  const rps = Math.round(sim.targetRate * RPS_SCALE);
  const n = sim.servers.length;

  return (
    <div className="grid grid-cols-[1.08fr_2.05fr_0.82fr_1.15fr] gap-2.5 px-4">
      {/* 1. Traffic Intensity */}
      <div className="rounded-xl border border-slate-200 bg-white px-3 py-2 shadow-sm">
        <div className="mb-1.5 flex items-center justify-between">
          <span className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wide text-slate-500">
            <Activity size={14} className="text-blue-600" /> Traffic Intensity
          </span>
          <span className="font-mono text-[11px] font-bold text-blue-700">{rps} req/s</span>
        </div>
        <input type="range" min={0} max={100} value={sim.intensity} onChange={(e) => onIntensity(+e.target.value)} className="traffic w-full" />
        <div className="mt-1.5 grid grid-cols-3 gap-1">
          {PRESETS.map((p, i) => (
            <button
              key={p.label}
              onClick={() => onIntensity(p.value)}
              className={`rounded-md border px-1 py-1 text-[9.5px] font-bold leading-tight transition ${
                sim.intensity === p.value
                  ? ['border-emerald-500 bg-emerald-50 text-emerald-800', 'border-amber-500 bg-amber-50 text-amber-800', 'border-rose-500 bg-rose-50 text-rose-800'][i]
                  : 'border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100'
              }`}
            >
              {p.label}
            </button>
          ))}
        </div>
      </div>

      {/* 2. Routing & Fault-Tolerance Mode */}
      <div className="rounded-xl border border-slate-200 bg-white px-3 py-2 shadow-sm">
        <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wide text-slate-500">
          <GitBranch size={14} className="text-blue-600" /> Routing &amp; Fault-Tolerance Mode
        </div>
        <div className="grid grid-cols-4 gap-1.5">
          {MODES.map((m, i) => {
            const active = sim.mode === m.id;
            return (
              <button
                key={m.id}
                onClick={() => onMode(m.id)}
                className={`rounded-lg border px-2 py-1.5 text-[10.5px] font-bold leading-tight transition ${
                  active
                    ? m.id === 'proposed'
                      ? 'border-emerald-600 bg-emerald-600 text-white shadow-sm'
                      : 'border-blue-600 bg-blue-600 text-white shadow-sm'
                    : 'border-slate-200 bg-slate-50 text-slate-700 hover:border-slate-300 hover:bg-slate-100'
                }`}
              >
                <span className="mr-1 font-mono text-[9.5px] opacity-75">{i + 1}.</span>
                {m.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* 3. Dynamic Server Cluster */}
      <div className="rounded-xl border border-slate-200 bg-white px-3 py-2 shadow-sm">
        <div className="mb-1.5 flex items-center justify-between">
          <span className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wide text-slate-500">
            <Server size={14} className="text-emerald-600" /> Servers
          </span>
          <span className="font-mono text-[11px] font-bold text-emerald-700">{n} / 5</span>
        </div>
        <div className="grid grid-cols-2 gap-1.5">
          <button
            onClick={onAdd}
            disabled={n >= 5}
            className="flex items-center justify-center gap-1 rounded-lg border border-emerald-200 bg-emerald-50 py-2 text-[10.5px] font-bold text-emerald-800 transition hover:bg-emerald-100 disabled:opacity-35"
          >
            <Plus size={13} /> Add Server
          </button>
          <button
            onClick={onRemove}
            disabled={n <= 2}
            className="flex items-center justify-center gap-1 rounded-lg border border-slate-200 bg-slate-50 py-2 text-[10.5px] font-bold text-slate-700 transition hover:bg-slate-100 disabled:opacity-35"
          >
            <Minus size={13} /> Remove
          </button>
        </div>
        <div className="mt-1 text-center text-[9.5px] text-slate-400">min 2 · max 5 nodes</div>
      </div>

      {/* 4. Separate Duplicate vs. Crash Buttons */}
      <div className="rounded-xl border border-slate-200 bg-white px-3 py-2 shadow-sm">
        <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wide text-slate-500">
          <Zap size={14} className="text-rose-600" /> Safety &amp; Fault Tests
        </div>
        <div className="grid grid-cols-2 gap-1.5">
          <motion.button
            whileTap={{ scale: 0.97 }}
            onClick={onDuplicate}
            className="flex items-center justify-center gap-1 rounded-lg border border-amber-300 bg-amber-50 px-2 py-2 text-[10.5px] font-bold text-amber-900 transition hover:bg-amber-100"
          >
            <Copy size={13} className="shrink-0" /> Send Duplicate Request
          </motion.button>
          <motion.button
            whileTap={{ scale: 0.97 }}
            onClick={onCrash}
            className="flex items-center justify-center gap-1 rounded-lg bg-rose-600 px-2 py-2 text-[10.5px] font-bold text-white shadow-sm transition hover:bg-rose-700"
          >
            <AlertTriangle size={13} className="shrink-0" /> Crash a Server
          </motion.button>
        </div>
        <div className="mt-1 text-center text-[9.5px] text-slate-400">watch live pulses to Redis / Postgres / Reconciler</div>
      </div>
    </div>
  );
}

// =============================================================================================
// NARRATION STRIP
// =============================================================================================
function Narration({ sim }) {
  const m = MODE_MAP[sim.mode];
  const rps = Math.round(sim.rate * RPS_SCALE);
  const n = sim.servers.length;
  const small = sim.servers[0];
  const top = topCapacityServer(sim);
  const wStr = sim.servers.map((s) => `${s.name.replace('Server-', 'S')}=${Math.round((sim.weights[s.id] || 0) * 100)}%`).join(', ');
  const Arrow = () => <ArrowRight size={13} className="shrink-0 text-slate-400" />;

  let icon, bgBorder, body, chain;
  if (sim.recoveryNotice) {
    icon = <CheckCircle2 size={18} className="text-emerald-600" />;
    bgBorder = 'border-emerald-300 bg-emerald-50/90';
    chain = (
      <div className="flex flex-wrap items-center gap-1.5">
        <Chip tone="emerald">Queue Jam Clearing</Chip>
        <Arrow />
        <Chip tone="blue">{sim.recoveryNotice.text}</Chip>
      </div>
    );
    body = 'Green rebalance packets are visibly draining out of overloaded Server-1 into healthy higher-capacity servers.';
  } else if (m.predictive) {
    icon = <Brain size={18} className="text-blue-600" />;
    bgBorder = m.id === 'proposed' ? 'border-emerald-200 bg-white' : 'border-blue-200 bg-white';
    chain = (
      <div className="flex flex-wrap items-center gap-1.5">
        <Chip tone="blue">Predicted Traffic: {Math.round(sim.forecastRps)} req/s</Chip>
        <Arrow />
        <Chip tone={sim.alpha >= 0.75 ? 'rose' : sim.alpha >= 0.2 ? 'amber' : 'emerald'}>
          Burst Intensity: {burstIntensityLabel(sim.alpha)}
        </Chip>
        <Arrow />
        <Chip tone="slate">Weights: {wStr}</Chip>
        <Arrow />
        <Chip tone="emerald">{sim.decisionSnapshot.summary}</Chip>
      </div>
    );
    body =
      m.id === 'proposed'
        ? sim.alpha >= 0.5
          ? `Surge predicted ahead of time — Gateway routes ${Math.round((sim.weights[top.id] || 0.7) * 100)}% to 8-slot ${top.name} (Healthy!), while live pulses show Redis Lock, Postgres Ledger, and Auto-Reconciler protecting every transaction.`
          : 'Proposed System: watch each individual request get checked by Redis, logged PENDING in Postgres, processed in a server slot, and updated to COMMITTED.'
        : 'Base Paper (Predictive Only): shifts surge load to 8-slot Server-3 so queues stay healthy, but Redis Lock, Postgres Ledger, and Reconciler are disabled.';
  } else if (m.routing === 'rr') {
    icon = <Repeat size={18} className="text-slate-600" />;
    bgBorder = small.jammed ? 'border-rose-300 bg-rose-50/60' : 'border-slate-200 bg-white';
    chain = (
      <div className="flex flex-wrap items-center gap-1.5">
        <Chip>Equal Turn-by-Turn Split</Chip>
        <Arrow />
        <Chip tone="blue">{Math.round(100 / n)}% to every server (≈ {Math.round(rps / n)} req/s each)</Chip>
        <Arrow />
        <Chip tone={small.jammed ? 'rose' : 'amber'}>
          {small.jammed ? `${small.name} (1 Slot) Jammed! Switch to Predictive or click + Add Server` : `${small.name} has 1 slot — will jam during a High Traffic Spike`}
        </Chip>
      </div>
    );
    body = `Round-Robin sends equal traffic to 1-slot ${small.name} and 8-slot Server-3. Under High Traffic Spike, Server-1 jams — click "+ Add Server" or switch to Predictive to watch the waiting packets drain out!`;
  } else {
    icon = <Scale size={18} className="text-blue-600" />;
    bgBorder = 'border-amber-200 bg-white';
    chain = (
      <div className="flex flex-wrap items-center gap-1.5">
        <Chip>Reactive Rule: Fewest Active Requests</Chip>
        <Arrow />
        <Chip tone="blue">{sim.decisionSnapshot.summary}</Chip>
        <Arrow />
        <Chip tone="amber">Redis Lock active · No Postgres Ledger or Reconciler</Chip>
      </div>
    );
    body = 'Least-Connections + Cache uses Redis to bounce back duplicates, but crashed requests are never saved in Postgres or healed by a Reconciler.';
  }

  return (
    <div className={`mx-4 flex items-center gap-3 rounded-xl border px-3 py-1.5 shadow-sm transition-colors ${bgBorder}`}>
      <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-slate-100">{icon}</div>
      <div className="min-w-0 flex-1">
        {chain}
        <p className="mt-0.5 truncate text-[11px] text-slate-600" title={body}>{body}</p>
      </div>
    </div>
  );
}

// =============================================================================================
// STAGE NODES
// =============================================================================================
function placed(r) {
  return { left: r.x - r.w / 2, top: r.y - r.h / 2, width: r.w, height: r.h };
}

function ClientNode({ sim, L }) {
  const rps = Math.round(sim.rate * RPS_SCALE);
  const reg = trafficRegime(sim.intensity);
  return (
    <motion.div className="absolute z-10" animate={placed(L.client)} transition={{ duration: 0.45 }}>
      <Tip
        side="right"
        title="Clients / Users"
        lines={[
          'Emits well-spaced requests with unique Request IDs. Use the Speed Toggle (0.5x / 1x / 2x) in the top bar to watch slowly or gather metrics quickly.',
          `Current Pattern: ${reg === 'surge' ? 'Surge Batches' : 'Individual Requests'} (${rps} req/s)`,
          `Latest Request ID: #${sim.lastKeyNum} · Retries Sent: ${sim.retries}`,
        ]}
        className="h-full"
      >
        <div className="flex h-full flex-col rounded-xl border border-slate-200 bg-white p-2.5 shadow-sm">
          <div className="flex items-center gap-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-blue-50">
              <Users size={16} className="text-blue-600" />
            </div>
            <div>
              <div className="text-[12px] font-bold text-slate-900">Clients / Users</div>
              <div className="text-[9.5px] text-slate-500">{reg === 'surge' ? 'Surge Batches' : 'Spaced Requests'}</div>
            </div>
          </div>
          <div className="mt-2 space-y-1 text-[10px]">
            <div className="flex justify-between"><span className="text-slate-500">Rate</span><span className="font-mono font-bold text-blue-700">{rps} req/s</span></div>
            <div className="flex justify-between"><span className="text-slate-500">Request ID</span><span className="font-mono font-bold text-slate-800">#{sim.lastKeyNum}</span></div>
            <div className="flex justify-between"><span className="text-slate-500">Retries</span><span className="font-mono font-bold text-amber-700">{sim.retries}</span></div>
          </div>
          <div className="mt-auto flex gap-2 text-[9px] text-slate-500">
            <span className="flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-blue-600" />Req</span>
            <span className="flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-amber-500" />Dup/Retry</span>
          </div>
        </div>
      </Tip>
    </motion.div>
  );
}

function AINode({ sim, L }) {
  const m = MODE_MAP[sim.mode];
  const active = m.predictive;
  return (
    <motion.div className="absolute z-10" animate={{ ...placed(L.ai), opacity: active ? 1 : 0.4 }} transition={{ duration: 0.4 }}>
      <Tip
        side="bottom"
        widthPx={286}
        title="XGBoost AI Predictor (5-Second Lookahead)"
        lines={[
          active
            ? 'Forecasts incoming traffic 5 seconds ahead and sends rectangular directive tags down the vertical arrow to update Gateway weights before queues fill.'
            : 'Inactive in this mode — Round-Robin and Least-Connections do not forecast future traffic.',
          `Predicted Traffic: ${Math.round(sim.forecastRps)} req/s`,
          `Burst Intensity: ${burstIntensityLabel(sim.alpha)}`,
        ]}
        className="h-full"
      >
        <div className={`flex h-full items-center gap-2.5 rounded-xl border bg-white px-3 shadow-sm ${active ? 'border-blue-300' : 'border-slate-200'}`}>
          <div className={`relative flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${active ? 'bg-blue-50 text-blue-600' : 'bg-slate-100 text-slate-400'}`}>
            <Brain size={19} />
            {active && <Sparkles size={11} className="absolute -right-1 -top-1 text-amber-500" />}
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-[11.5px] font-bold text-slate-900">XGBoost AI Predictor</div>
            <div className="text-[10px] text-slate-500">
              {active ? `Predicted Traffic: ${Math.round(sim.forecastRps)} req/s` : 'Inactive in this mode'}
            </div>
            <div className={`text-[10px] font-semibold ${active ? (sim.alpha >= 0.75 ? 'text-rose-600' : 'text-blue-700') : 'text-slate-400'}`}>
              Burst Intensity: {burstIntensityLabel(sim.alpha)}
            </div>
          </div>
        </div>
      </Tip>
    </motion.div>
  );
}

// =============================================================================================
// 4. API GATEWAY WITH LIVE DECISION BREAKDOWN (Exact live scores on every server!)
// =============================================================================================
function GatewayNode({ sim, L }) {
  const m = MODE_MAP[sim.mode];
  const snap = sim.decisionSnapshot;
  const wList = sim.servers.map((s) => `${s.name.replace('Server-', 'S')}=${Math.round((sim.weights[s.id] || 0) * 100)}%`).join(', ');

  return (
    <motion.div className="absolute z-10" animate={placed(L.gw)} transition={{ duration: 0.45 }}>
      <Tip
        side="top"
        widthPx={296}
        title="Node.js API Gateway — Live Decision Breakdown"
        lines={[
          'Before forwarding a request, the Gateway checks Redis Lock (duplicate check), writes PENDING to PostgreSQL (if enabled), and picks the target server using the live calculation shown.',
          m.routing === 'pred'
            ? `Formula: Active Requests ÷ Server Weight (lowest wins)`
            : m.routing === 'lc'
            ? 'Formula: Fewest Active Requests (reactive)'
            : 'Formula: Equal turn-by-turn rotation (ignores server size)',
          snap.summary,
        ]}
        className="h-full"
      >
        <div className="flex h-full flex-col justify-between rounded-xl border border-slate-300 bg-white p-2.5 shadow-sm">
          {/* Header */}
          <div className="flex items-center justify-between gap-1">
            <div className="flex items-center gap-1.5">
              <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-slate-100">
                <Router size={15} className="text-slate-700" />
              </div>
              <div>
                <div className="text-[12px] font-bold leading-tight text-slate-900">Node.js API Gateway</div>
                <div className="text-[9.5px] font-semibold text-blue-600">Live Decision Breakdown</div>
              </div>
            </div>
            <Chip tone={m.predictive ? 'blue' : 'slate'} className="text-[9px]">
              {m.routing === 'pred' ? 'Predictive' : m.routing === 'lc' ? 'Least-Conn' : 'Round-Robin'}
            </Chip>
          </div>

          {/* Line 1: Weight Formula */}
          <div className="rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-[9.5px] leading-snug text-slate-700">
            {m.routing === 'pred' ? (
              <>
                <span className="font-semibold text-slate-500">Burst Intensity = {sim.alpha.toFixed(2)} → </span>
                <span className="font-mono font-bold text-blue-700">{wList}</span>
              </>
            ) : m.routing === 'rr' ? (
              <span className="font-mono font-semibold text-slate-600">Static Blind Split → {wList}</span>
            ) : (
              <span className="font-semibold text-slate-600">Reactive Rule → Picks fewest active requests</span>
            )}
          </div>

          {/* Line 2: Live Per-Server Calculation Rows */}
          <div className="grid grid-cols-1 gap-0.5 rounded-md border border-blue-100 bg-blue-50/40 px-2 py-1 font-mono text-[9.5px]">
            {snap.scores.slice(0, 4).map((sc) => {
              const isWinner = sc.id === snap.chosenId;
              return (
                <div key={sc.id} className={`flex items-center justify-between ${isWinner ? 'font-bold text-emerald-700' : 'text-slate-600'}`}>
                  {m.routing === 'pred' ? (
                    <span>
                      {sc.short}: {sc.active} ÷ {sc.weight.toFixed(2)} = <strong>{sc.score.toFixed(1)}</strong>
                    </span>
                  ) : m.routing === 'lc' ? (
                    <span>
                      {sc.short}: <strong>{sc.active}</strong> active
                    </span>
                  ) : (
                    <span>
                      {sc.short}: {Math.round(sc.weight * 100)}% equal share ({sc.active} active)
                    </span>
                  )}
                  {isWinner && <span className="rounded bg-emerald-100 px-1 text-[8.5px] font-extrabold text-emerald-800">★ Lowest</span>}
                </div>
              );
            })}
          </div>

          {/* Verdict */}
          <div className="truncate text-[10px] font-bold text-emerald-700" title={snap.summary}>
            → {snap.summary}
          </div>
        </div>
      </Tip>
    </motion.div>
  );
}

// =============================================================================================
// 5. SERVER CARD — 1 Slot (Small) | 3 Slots (Medium) | 8 Slots (Large, 4x2 grid!)
// =============================================================================================
function ServerCard({ sim, s, r }) {
  const m = MODE_MAP[sim.mode];
  const w = sim.weights[s.id] || 0;
  const inflight = inflightOf(s);
  const busy = busyOf(s);
  const crashedRecently = sim.time - s.crashAt < 0.7;
  const jamShake = s.jammed && m.routing === 'rr' && !sim.paused;
  const loadScore = (inflight / Math.max(w, 0.01)).toFixed(1);

  const badge =
    m.routing === 'pred' ? (
      <>
        <Chip tone="blue">Weight {Math.round(w * 100)}%</Chip>
        <Chip tone="slate">Score {loadScore}</Chip>
      </>
    ) : m.routing === 'rr' ? (
      <Chip>Share {Math.round(w * 100)}%</Chip>
    ) : (
      <Chip tone="blue">Active {inflight}</Chip>
    );

  // 8 slots renders as a crisp 4x2 grid; 1 or 3 slots renders in 1 clean row
  const gridCols = s.slotsCount >= 8 ? 4 : s.slotsCount;
  const slotHeight = s.slotsCount >= 8 ? 'h-[22px]' : 'h-7';
  const maxQueueDots = 10;

  return (
    <motion.div
      className="absolute z-10"
      initial={{ opacity: 0, x: 50, ...placed(r) }}
      animate={{ opacity: 1, x: 0, ...placed(r) }}
      exit={{ opacity: 0, x: 50, scale: 0.94 }}
      transition={{ duration: 0.45 }}
    >
      <div
        className={`flex h-full flex-col justify-between rounded-xl border px-2.5 py-2 shadow-sm transition-colors duration-300 ${crashedRecently ? 'animate-crash' : jamShake ? 'animate-shake' : ''} ${
          s.jammed ? 'border-rose-400 bg-rose-50/75' : 'border-slate-200 bg-white'
        }`}
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-1">
          <Tip
            side="left"
            widthPx={268}
            title={`${s.name} (${s.size} — ${s.slotsCount} Processing Slot${s.slotsCount > 1 ? 's' : ''})`}
            lines={[
              `${s.slotsCount} static processing slot${s.slotsCount > 1 ? 's' : ''} (${s.slotsCount}x capacity). Incoming requests sit briefly in a slot while executing, then complete.`,
              `Busy Slots: ${busy}/${s.slotsCount} · Waiting Queue: ${s.queue.length} · Done: ${s.completed}`,
              `Estimated Capacity: ~${Math.round(capacityRps(s))} req/s`,
            ]}
          >
            <div className="flex cursor-default items-center gap-1.5">
              <Server size={13} className={s.jammed ? 'text-rose-600' : 'text-slate-600'} />
              <span className="text-[11.5px] font-bold text-slate-900">{s.name}</span>
              <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-slate-600">
                {s.slotsCount} {s.slotsCount === 1 ? 'Slot' : 'Slots'}
              </span>
            </div>
          </Tip>
          <div className="flex gap-1">{badge}</div>
        </div>

        {/* Static Request Slots */}
        <Tip
          side="left"
          widthPx={258}
          title={`${s.name} Request Slots (${busy}/${s.slotsCount} Busy)`}
          lines={[
            'Each slot handles 1 active request at a time. Server-3 has 8 slots so it absorbs a 70% traffic surge with zero queue buildup.',
            `Currently Occupied: ${busy} of ${s.slotsCount}`,
          ]}
        >
          <div className="grid gap-1" style={{ gridTemplateColumns: `repeat(${gridCols}, minmax(0, 1fr))` }}>
            {s.slots.map((slot, k) => {
              const pct = slot ? clamp((1 - slot.rem / slot.total) * 100, 10, 100) : 0;
              const isAlert = slot && (slot.pkt.kind === 'retry' || slot.pkt.kind === 'duplicate');
              return (
                <div
                  key={k}
                  className={`relative flex ${slotHeight} items-center justify-center overflow-hidden rounded-md border text-[9px] font-bold transition-colors ${
                    slot
                      ? isAlert
                        ? 'border-amber-300 bg-amber-50 text-amber-800'
                        : 'border-blue-200 bg-blue-50 text-blue-700'
                      : 'border-dashed border-slate-200 bg-slate-50/80 text-slate-400'
                  }`}
                >
                  {slot ? (
                    <span className="z-10 flex items-center gap-1 font-mono">
                      <span className={`h-1.5 w-1.5 rounded-full ${isAlert ? 'bg-amber-500' : 'bg-blue-600'}`} />
                      {s.slotsCount <= 3 ? slot.pkt.key : ''}
                    </span>
                  ) : (
                    <span className="text-[8.5px] font-medium">Idle</span>
                  )}
                  {slot && (
                    <div
                      className={`absolute bottom-0 left-0 h-[3px] transition-all duration-150 ${isAlert ? 'bg-amber-500' : 'bg-blue-600'}`}
                      style={{ width: `${pct}%` }}
                    />
                  )}
                </div>
              );
            })}
          </div>
        </Tip>

        {/* Waiting Queue */}
        <Tip
          side="left"
          widthPx={258}
          title={`${s.name} Waiting Queue`}
          lines={[
            'Packets wait here when all slots are busy. Click "+ Add Server" or switch to Predictive mode to visibly drain jammed packets out.',
            `Waiting: ${s.queue.length} · Completed: ${s.completed}`,
          ]}
        >
          <div className="flex items-center justify-between gap-2">
            <div className={`flex h-4 flex-1 items-center gap-1 overflow-hidden rounded-md px-1.5 ${s.jammed ? 'bg-rose-100/90' : 'bg-slate-100'}`}>
              <AnimatePresence initial={false}>
                {s.queue.slice(0, maxQueueDots).map((q, i) => (
                  <motion.span
                    key={`${q.key}_${q.arrived}_${i}`}
                    initial={{ scale: 0, opacity: 0 }}
                    animate={{ scale: 1, opacity: 1 }}
                    exit={{ scale: 0, opacity: 0 }}
                    className={`h-2 w-2 shrink-0 rounded-full ${q.kind === 'retry' ? 'bg-amber-500' : i >= QUEUE_JAM - 1 ? 'bg-rose-600' : 'bg-blue-500'}`}
                  />
                ))}
              </AnimatePresence>
              {s.queue.length > maxQueueDots && <span className="font-mono text-[9px] font-bold text-rose-700">+{s.queue.length - maxQueueDots}</span>}
              {s.queue.length === 0 && <span className="text-[9px] text-slate-400">Queue empty</span>}
            </div>
            <span className="shrink-0 font-mono text-[9px] font-semibold text-slate-500">Done: {s.completed}</span>
          </div>
        </Tip>
      </div>

      <AnimatePresence>
        {s.jammed && (
          <motion.div
            initial={{ opacity: 0, scale: 0.85 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.85 }}
            className="absolute -top-2 right-3 animate-blink rounded-md bg-rose-600 px-1.5 py-0.5 text-[9px] font-extrabold tracking-wide text-white shadow-sm"
          >
            QUEUE JAMMED!
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}

// =============================================================================================
// 3. THREE SEPARATE CONNECTED NODES: REDIS LOCK, POSTGRESQL LEDGER, AUTO-RECONCILER
// =============================================================================================
function RedisNode({ sim, L }) {
  const m = MODE_MAP[sim.mode];
  const on = m.safety !== 'none';
  const st = curStats(sim);
  const rs = sim.redisState;
  const borderCls = !on
    ? rs.tone === 'rose'
      ? 'border-rose-400 bg-rose-50/70'
      : 'border-slate-200 bg-slate-50/70 opacity-55'
    : rs.tone === 'rose'
    ? 'border-rose-400 bg-rose-50/70'
    : rs.tone === 'blue'
    ? 'border-blue-400 bg-blue-50/60'
    : 'border-blue-200 bg-white';

  return (
    <motion.div className="absolute z-10" animate={placed(L.redis)} transition={{ duration: 0.45 }}>
      <Tip
        side="top"
        widthPx={268}
        title="Redis Lock (Duplicate Blocker)"
        lines={[
          'Fast in-memory lock checked by the API Gateway on every request. If a duplicate Request ID arrives, Redis bounces it back immediately with "Blocked by Redis!".',
          on ? `Status: Active · Duplicates Blocked: ${st.dupBlocked}` : 'Status: Disabled in this mode (duplicates slip through!)',
        ]}
        className="h-full"
      >
        <div className={`flex h-full flex-col justify-between rounded-xl border p-2.5 shadow-sm transition-colors ${borderCls}`}>
          <div className="flex items-center justify-between gap-1">
            <span className="flex items-center gap-1 text-[11px] font-extrabold text-slate-900">
              <Lock size={13} className={on ? 'text-blue-600' : 'text-slate-400'} /> Redis Lock
            </span>
            <Chip tone={on ? 'blue' : 'rose'} className="text-[8.5px]">{on ? 'ON' : 'OFF'}</Chip>
          </div>
          <div className="text-[9.5px] font-semibold text-slate-500">Duplicate Blocker</div>
          <div className={`truncate rounded px-1.5 py-1 text-[9.5px] font-bold ${rs.tone === 'rose' ? 'bg-rose-100 text-rose-800' : rs.tone === 'blue' ? 'bg-blue-100 text-blue-800' : 'bg-slate-100 text-slate-600'}`} title={rs.status}>
            {on ? rs.status : rs.tone === 'rose' ? rs.status : 'Disabled (No Lock)'}
          </div>
          <div className="font-mono text-[9px] text-slate-500">
            Blocked: <strong className="text-blue-700">{st.dupBlocked}</strong> · Dups: <strong className={st.dups ? 'text-rose-600' : 'text-emerald-700'}>{st.dups}</strong>
          </div>
        </div>
      </Tip>
    </motion.div>
  );
}

function PostgresNode({ sim, L }) {
  const m = MODE_MAP[sim.mode];
  const on = m.safety === 'ledger';
  const hasStuck = sim.pgRows.some((r) => r.stuck);
  const incCrash = sim.incident && sim.incident.type === 'crash' && sim.time - sim.incident.t0 < 10;

  const borderCls = !on
    ? incCrash
      ? 'border-rose-400 bg-rose-50/70'
      : 'border-slate-200 bg-slate-50/70 opacity-55'
    : hasStuck
    ? 'border-amber-400 bg-amber-50/70'
    : 'border-emerald-200 bg-white';

  return (
    <motion.div className="absolute z-10" animate={placed(L.pg)} transition={{ duration: 0.45 }}>
      <Tip
        side="top"
        widthPx={276}
        title="PostgreSQL Ledger (State Tracker)"
        lines={[
          'Durably writes every request as PENDING before processing, then updates to COMMITTED when finished. If a server crashes, the stuck PENDING row stays safely recorded here for the Auto-Reconciler.',
          on ? `Status: Active · Tracking ${sim.pgRows.length} recent rows` : 'Status: Disabled — crashed work is lost!',
        ]}
        className="h-full"
      >
        <div className={`flex h-full flex-col justify-between rounded-xl border p-2.5 shadow-sm transition-colors ${borderCls}`}>
          <div className="flex items-center justify-between gap-1">
            <span className="flex items-center gap-1 text-[11px] font-extrabold text-slate-900">
              <Database size={13} className={on ? 'text-amber-600' : 'text-slate-400'} /> Postgres
            </span>
            <Chip tone={on ? (hasStuck ? 'amber' : 'emerald') : 'rose'} className="text-[8.5px]">
              {on ? (hasStuck ? 'STUCK PENDING' : 'LEDGER ON') : 'OFF'}
            </Chip>
          </div>
          {on ? (
            <div className="space-y-0.5 font-mono text-[9px]">
              {sim.pgRows.length === 0 ? (
                <div className="text-slate-400">Waiting for transactions…</div>
              ) : (
                sim.pgRows.slice(0, 3).map((r) => (
                  <div
                    key={r.key}
                    className={`flex items-center justify-between rounded px-1 py-0.5 ${
                      r.stuck
                        ? 'bg-amber-200/80 font-bold text-amber-900'
                        : r.status === 'COMMITTED'
                        ? 'bg-emerald-50 text-emerald-800'
                        : 'bg-amber-50 text-amber-800'
                    }`}
                  >
                    <span>{r.stuck ? `⚠ ${r.key}` : r.key}</span>
                    <span className="font-extrabold">{r.status}</span>
                  </div>
                ))
              )}
            </div>
          ) : (
            <div className={`rounded px-1.5 py-1.5 text-[9.5px] font-bold ${incCrash ? 'bg-rose-100 text-rose-800' : 'bg-slate-100 text-slate-500'}`}>
              {incCrash ? 'No Ledger → Crashed task lost / orphaned!' : 'Disabled (No State Ledger)'}
            </div>
          )}
        </div>
      </Tip>
    </motion.div>
  );
}

function ReconcilerNode({ sim, L }) {
  const m = MODE_MAP[sim.mode];
  const on = m.safety === 'ledger';
  const st = curStats(sim);
  const rc = sim.reconcilerState;
  const incCrash = sim.incident && sim.incident.type === 'crash' && sim.time - sim.incident.t0 < 10;

  const borderCls = !on
    ? incCrash
      ? 'border-rose-400 bg-rose-50/70'
      : 'border-slate-200 bg-slate-50/70 opacity-55'
    : rc.tone === 'emerald'
    ? 'border-emerald-400 bg-emerald-50/70'
    : rc.tone === 'amber'
    ? 'border-amber-400 bg-amber-50/70'
    : 'border-emerald-200 bg-white';

  return (
    <motion.div className="absolute z-10" animate={placed(L.reconciler)} transition={{ duration: 0.45 }}>
      <Tip
        side="top"
        widthPx={272}
        title="Auto-Reconciler (Background Healer)"
        lines={[
          'Periodically sweeps PostgreSQL for stuck PENDING rows left behind by crashed servers, executes them safely, and sends a green COMMITTED update back to PostgreSQL.',
          on ? `Status: Active · Crashes Healed: ${st.healed}` : 'Status: Disabled — crashed work stays lost forever',
        ]}
        className="h-full"
      >
        <div className={`flex h-full flex-col justify-between rounded-xl border p-2.5 shadow-sm transition-colors ${borderCls}`}>
          <div className="flex items-center justify-between gap-1">
            <span className="flex items-center gap-1 text-[11px] font-extrabold text-slate-900">
              <ShieldCheck size={13} className={on ? 'text-emerald-600' : 'text-slate-400'} /> Reconciler
            </span>
            <Chip tone={on ? 'emerald' : 'rose'} className="text-[8.5px]">{on ? 'ON' : 'OFF'}</Chip>
          </div>
          <div className="text-[9.5px] font-semibold text-slate-500">Background Healer</div>
          <div className={`truncate rounded px-1.5 py-1 text-[9.5px] font-bold ${!on && incCrash ? 'bg-rose-100 text-rose-800' : rc.tone === 'emerald' ? 'bg-emerald-100 text-emerald-800' : rc.tone === 'amber' ? 'bg-amber-100 text-amber-900' : 'bg-slate-100 text-slate-600'}`} title={rc.status}>
            {on ? rc.status : incCrash ? 'No Healer → Request Lost!' : 'Disabled (No Healer)'}
          </div>
          <div className="font-mono text-[9px] text-slate-500">
            Healed: <strong className="text-emerald-700">{st.healed}</strong> · Lost: <strong className={st.orphaned ? 'text-rose-600' : 'text-emerald-700'}>{st.orphaned}</strong>
          </div>
        </div>
      </Tip>
    </motion.div>
  );
}

// =============================================================================================
// 4-MODEL METRICS COMPARISON TABLE (Bottom-Left — Blank "—" Until Tested)
// =============================================================================================
function ComparisonTable({ sim, onMode, onReset }) {
  const liveJam = sim.servers.some((s) => s.jammed);

  function healthCell(mId, st) {
    if (!st.tested) return { text: '—', cls: 'text-slate-400' };
    const isCurrent = mId === sim.mode;
    if (isCurrent && liveJam) return { text: 'Overloaded!', cls: 'text-rose-600 font-bold' };
    if (st.peakJam && st.jamTime > 1.2) return { text: 'Overloaded', cls: 'text-rose-600 font-semibold' };
    return { text: 'Healthy', cls: 'text-emerald-700 font-semibold' };
  }

  function safetyCell(mId, st) {
    if (!st.tested) return { text: '—', cls: 'text-slate-400' };
    const totalEvents = st.crashes + st.dups + st.dupBlocked;
    if (totalEvents === 0) return { text: 'Untested', cls: 'text-slate-400' };
    const m = MODE_MAP[mId];
    if (m.safety === 'ledger') return { text: `0 Dup · ${st.healed} Healed`, cls: 'text-emerald-700 font-bold' };
    if (m.safety === 'cache') return { text: `0 Dup · ${st.orphaned} Lost`, cls: 'text-amber-700 font-bold' };
    return { text: `${st.dups} Dup · ${st.orphaned} Lost`, cls: 'text-rose-600 font-bold' };
  }

  return (
    <div style={{ width: TABLE_W }} className="absolute bottom-2.5 left-3 z-20 rounded-xl border border-slate-200 bg-white p-2.5 shadow-sm">
      <div className="mb-1.5 flex items-center justify-between">
        <span className="flex items-center gap-1.5 text-[10.5px] font-bold uppercase tracking-wide text-slate-600">
          <Gauge size={13} className="text-blue-600" /> 4-Model Live Comparison
        </span>
        <button onClick={onReset} className="flex items-center gap-1 rounded-md border border-slate-200 bg-slate-50 px-1.5 py-0.5 text-[9.5px] font-bold text-slate-600 hover:bg-slate-100">
          <RotateCcw size={10} /> Reset
        </button>
      </div>

      <table className="w-full border-collapse text-left text-[10px]">
        <thead>
          <tr className="border-b border-slate-200 text-[9px] uppercase tracking-wider text-slate-400">
            <th className="pb-1 font-bold">Method</th>
            <th className="pb-1 font-bold">Avg Resp</th>
            <th className="pb-1 font-bold">Done</th>
            <th className="pb-1 font-bold">Health</th>
            <th className="pb-1 font-bold">Safety</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {MODES.map((m) => {
            const st = sim.modeStats[m.id];
            const active = sim.mode === m.id;
            const lat = avgLatencyMs(st);
            const hc = healthCell(m.id, st);
            const sc = safetyCell(m.id, st);
            return (
              <tr
                key={m.id}
                onClick={() => onMode(m.id)}
                className={`cursor-pointer transition-colors ${active ? 'bg-blue-50/75' : 'hover:bg-slate-50'}`}
                title="Click to test this routing method"
              >
                <td className="py-1 pr-1.5 font-semibold text-slate-800">
                  <span className="flex items-center gap-1.5">
                    <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${active ? 'bg-blue-600' : st.tested ? 'bg-slate-400' : 'bg-slate-200'}`} />
                    <span className="truncate">{m.short}</span>
                  </span>
                </td>
                <td className="py-1 pr-1.5 font-mono text-slate-700">{!st.tested || lat == null ? '—' : `${Math.round(lat)} ms`}</td>
                <td className="py-1 pr-1.5 font-mono text-slate-700">{!st.tested ? '—' : st.completed}</td>
                <td className={`py-1 pr-1.5 ${hc.cls}`}>{hc.text}</td>
                <td className={`py-1 font-mono text-[9.5px] ${sc.cls}`}>{sc.text}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// =============================================================================================
// 2. DIRECTIONAL FLOW ARROWS EVERYWHERE (SVG Markers + Animated Lines)
// =============================================================================================
function Pipes({ sim, L }) {
  const m = MODE_MAP[sim.mode];
  const cOut = { x: L.client.x + L.client.w / 2, y: L.client.y };
  const gIn = { x: L.gw.x - L.gw.w / 2 - 4, y: L.gw.y };
  const trafficW = 2.5 + (sim.rate / 6.35) * 4.5;

  const beamTop = L.ai.y + L.ai.h / 2;
  const beamBot = L.gw.y - L.gw.h / 2 - 4;
  const beamX = L.ai.x;

  // Infrastructure connectors: GW -> Redis, GW -> PG, Reconciler <-> PG
  const gwToRedisA = infraAnchor(L, 'gw', 'redis');
  const gwToRedisB = { x: L.redis.x, y: L.redis.y - L.redis.h / 2 - 4 };
  const gwToPgA = infraAnchor(L, 'gw', 'pg');
  const gwToPgB = { x: L.pg.x, y: L.pg.y - L.pg.h / 2 - 4 };
  const pgRight = { x: L.pg.x + L.pg.w / 2 + 4, y: L.pg.y };
  const recLeft = { x: L.reconciler.x - L.reconciler.w / 2 - 4, y: L.reconciler.y };

  return (
    <svg className="pointer-events-none absolute inset-0 z-[1]" width={L.W} height={L.H}>
      <defs>
        {[
          ['arrBlue', '#2563eb'],
          ['arrSky', '#60a5fa'],
          ['arrAmber', '#d97706'],
          ['arrGreen', '#059669'],
          ['arrRose', '#e11d48'],
          ['arrSlate', '#94a3b8'],
        ].map(([id, color]) => (
          <marker key={id} id={id} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill={color} />
          </marker>
        ))}
      </defs>

      {/* Clients -> Gateway with directional arrow */}
      <line x1={cOut.x} y1={cOut.y} x2={gIn.x} y2={gIn.y} stroke="#60a5fa" strokeWidth={trafficW} markerEnd="url(#arrBlue)" />

      {/* XGBoost -> Gateway vertical control beam with arrow */}
      <line
        x1={beamX}
        y1={beamTop}
        x2={beamX}
        y2={beamBot}
        stroke={m.predictive ? '#2563eb' : '#cbd5e1'}
        strokeWidth={2.2}
        strokeDasharray="6 4"
        markerEnd={m.predictive ? 'url(#arrBlue)' : 'url(#arrSlate)'}
      />

      {/* Gateway <-> Redis Lock directional arrow */}
      <line
        x1={gwToRedisA.x}
        y1={gwToRedisA.y}
        x2={gwToRedisB.x}
        y2={gwToRedisB.y}
        stroke={m.safety !== 'none' ? '#3b82f6' : '#cbd5e1'}
        strokeWidth={1.8}
        strokeDasharray="4 4"
        markerEnd={m.safety !== 'none' ? 'url(#arrBlue)' : 'url(#arrSlate)'}
        markerStart={m.safety !== 'none' ? 'url(#arrRose)' : undefined}
      />

      {/* Gateway -> PostgreSQL Ledger directional arrow */}
      <line
        x1={gwToPgA.x}
        y1={gwToPgA.y}
        x2={gwToPgB.x}
        y2={gwToPgB.y}
        stroke={m.safety === 'ledger' ? '#d97706' : '#cbd5e1'}
        strokeWidth={1.8}
        strokeDasharray="4 4"
        markerEnd={m.safety === 'ledger' ? 'url(#arrAmber)' : 'url(#arrSlate)'}
      />

      {/* Reconciler <-> PostgreSQL bidirectional arrows */}
      <line
        x1={pgRight.x}
        y1={pgRight.y}
        x2={recLeft.x}
        y2={recLeft.y}
        stroke={m.safety === 'ledger' ? '#059669' : '#cbd5e1'}
        strokeWidth={2}
        strokeDasharray="4 3"
        markerStart={m.safety === 'ledger' ? 'url(#arrGreen)' : 'url(#arrSlate)'}
        markerEnd={m.safety === 'ledger' ? 'url(#arrGreen)' : 'url(#arrSlate)'}
      />

      {/* Gateway -> Servers curved routing pipes with directional arrowheads */}
      <AnimatePresence>
        {sim.servers.map((s) => {
          const c = srvCurve(L, s.id);
          if (!c) return null;
          const share = sim.weights[s.id] || 0;
          const isHigh = m.predictive && share > 0.45;
          const color = s.jammed ? '#e11d48' : isHigh ? '#2563eb' : '#60a5fa';
          const marker = s.jammed ? 'url(#arrRose)' : isHigh ? 'url(#arrBlue)' : 'url(#arrSky)';
          const d = curveD(c);
          return (
            <motion.g key={s.id} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.35 }}>
              <motion.path
                d={d}
                fill="none"
                strokeLinecap="round"
                markerEnd={marker}
                animate={{ d, strokeWidth: 2 + share * 8, stroke: color, strokeOpacity: 0.4 + share * 0.45 }}
                transition={{ duration: 0.5 }}
              />
            </motion.g>
          );
        })}
      </AnimatePresence>
    </svg>
  );
}

// =============================================================================================
// APP
// =============================================================================================
export default function App() {
  const simRef = useRef(null);
  if (!simRef.current) simRef.current = createSim();
  const sim = simRef.current;

  const [, setTick] = useState(0);
  const rerender = () => setTick((t) => (t + 1) % 1000000);
  const stageRef = useRef(null);
  const [size, setSize] = useState({ W: 1240, H: 540 });
  const layoutRef = useRef(null);
  const packetRenderRef = useRef(null);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setSize({ W: e.contentRect.width, H: e.contentRect.height }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    let raf;
    let last = performance.now();
    let acc = 0;
    const loop = (now) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      step(sim, dt);
      if (!sim.paused) {
        packetRenderRef.current && packetRenderRef.current();
        acc += dt;
        if (acc >= 0.1) {
          acc = 0;
          rerender();
        }
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const L = computeLayout(size.W, size.H, sim.servers);
  layoutRef.current = L;

  const handlers = {
    onIntensity: (v) => { setIntensity(sim, v); rerender(); packetRenderRef.current && packetRenderRef.current(); },
    onMode: (id) => { setMode(sim, id); rerender(); packetRenderRef.current && packetRenderRef.current(); },
    onAdd: () => { addServer(sim); rerender(); packetRenderRef.current && packetRenderRef.current(); },
    onRemove: () => { removeServer(sim); rerender(); packetRenderRef.current && packetRenderRef.current(); },
    onDuplicate: () => { sendDuplicate(sim); rerender(); packetRenderRef.current && packetRenderRef.current(); },
    onCrash: () => { crashServer(sim); rerender(); packetRenderRef.current && packetRenderRef.current(); },
  };

  return (
    <div className="flex h-screen flex-col gap-2 overflow-hidden bg-slate-50 pb-2.5 pt-2 text-slate-900">
      {/* Header + Speed Adjuster (Slow 0.5x | Normal 1x | Fast 2x) + Pause/Play */}
      <header className="flex items-center justify-between gap-3 px-4">
        <div className="min-w-0">
          <h1 className="truncate text-[16.5px] font-extrabold tracking-tight text-slate-900">
            Predictive Load Balancing &amp; Fault-Tolerant API Gateway{' '}
            <span className="font-normal text-slate-400">—</span>{' '}
            <span className="text-blue-600">Interactive Visual Simulation</span>
          </h1>
          <p className="text-[11px] font-medium text-slate-500">B.Tech Project (2023BCS040) | Step-by-Step Architecture &amp; Algorithm Visualizer</p>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {/* Speed Toggle */}
          <div className="flex items-center rounded-lg border border-slate-200 bg-white p-0.5 shadow-sm">
            {SPEEDS.map((sp) => (
              <button
                key={sp.label}
                onClick={() => { setSpeed(sim, sp.value); rerender(); }}
                className={`rounded-md px-2 py-1 text-[10.5px] font-bold transition ${
                  sim.speed === sp.value ? 'bg-blue-600 text-white' : 'text-slate-600 hover:bg-slate-100'
                }`}
              >
                {sp.label}
              </button>
            ))}
          </div>

          {/* Pause / Play */}
          <button
            onClick={() => { sim.paused = !sim.paused; rerender(); }}
            className={`flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-[10.5px] font-bold shadow-sm transition ${
              sim.paused
                ? 'border-emerald-500 bg-emerald-50 text-emerald-800 hover:bg-emerald-100'
                : 'border-slate-200 bg-white text-slate-700 hover:border-blue-300 hover:text-blue-700'
            }`}
          >
            {sim.paused ? <Play size={12} /> : <Pause size={12} />}
            {sim.paused ? 'Play' : 'Pause'}
          </button>
        </div>
      </header>

      <ControlBar sim={sim} {...handlers} />
      <Narration sim={sim} />

      {/* Stage */}
      <div ref={stageRef} className="stage-grid relative mx-4 min-h-0 flex-1 overflow-hidden rounded-2xl border border-slate-200 shadow-inner">
        <Pipes sim={sim} L={L} />
        <PacketLayer sim={sim} layoutRef={layoutRef} registerRef={packetRenderRef} />
        <ClientNode sim={sim} L={L} />
        <AINode sim={sim} L={L} />
        <GatewayNode sim={sim} L={L} />
        <AnimatePresence>
          {sim.servers.map((s) => (
            <ServerCard key={s.id} sim={sim} s={s} r={L.servers[s.id]} />
          ))}
        </AnimatePresence>
        {/* 3 Separate Connected Infrastructure Nodes */}
        <RedisNode sim={sim} L={L} />
        <PostgresNode sim={sim} L={L} />
        <ReconcilerNode sim={sim} L={L} />
        <ComparisonTable sim={sim} onMode={handlers.onMode} onReset={() => { resetCounters(sim); rerender(); }} />
      </div>
    </div>
  );
}

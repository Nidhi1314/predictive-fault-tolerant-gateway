/**
 * Step-by-step visual simulation engine.
 *
 * Improvements:
 *  - Adjustable speed multiplier: 0.5x (default Slow) | 1x (Normal) | 2x (Fast).
 *  - Fewer, well-spaced requests so every packet's path & gateway math is easy to watch.
 *  - Server capacities: Small = 1 slot (1x), Medium = 3 slots (3x), Large = 8 slots (8x),
 *    so Proposed / Base Paper absorb 70% surge load cleanly (Healthy) while Round-Robin
 *    visibly jams Server-1 (QUEUE JAMMED!).
 *  - Separate animated control/data pulses between:
 *      Gateway -> Redis Lock (check ID)
 *      Redis Lock -> Gateway (red bounce if duplicate!)
 *      Gateway -> PostgreSQL Ledger (save PENDING)
 *      Server  -> PostgreSQL Ledger (update COMMITTED)
 *      Auto-Reconciler <-> PostgreSQL Ledger (sweep & heal crashed PENDING tasks)
 *  - Direct animated packet draining from jammed Server-1 -> healthy/new server on recovery.
 */

export const SERVICE_TIME = 1.8; // seconds a request sits inside a server slot (at 1x speed)
export const RPS_SCALE = 55;
export const LATENCY_MS_SCALE = 55;
export const QUEUE_JAM = 5;
export const BURST_LOW = 150;
export const BURST_HIGH = 230;
export const STEP_DURATION = 1.35; // sim seconds between sequential recovery pulses

export const SERVER_POOL = [
  { name: 'Server-1', size: 'Small', slotsCount: 1, mem: 1, burstPriority: 1 },
  { name: 'Server-2', size: 'Medium', slotsCount: 3, mem: 4, burstPriority: 5 },
  { name: 'Server-3', size: 'Large', slotsCount: 8, mem: 8, burstPriority: 14 }, // 1:5:14 -> 5% / 25% / 70%
  { name: 'Server-4', size: 'Medium', slotsCount: 3, mem: 4, burstPriority: 5 },
  { name: 'Server-5', size: 'Large', slotsCount: 8, mem: 8, burstPriority: 14 },
];

export const MODES = [
  { id: 'rr', label: 'Round-Robin (No Ledger)', short: 'Round-Robin', routing: 'rr', safety: 'none', predictive: false },
  { id: 'lc', label: 'Least-Connections (+ Cache)', short: 'Least-Conn + Cache', routing: 'lc', safety: 'cache', predictive: false },
  { id: 'base', label: 'Base Paper (Predictive, No Ledger)', short: 'Base Paper (Pred)', routing: 'pred', safety: 'none', predictive: true },
  { id: 'proposed', label: 'Proposed System (Predictive + Ledger + Reconciler)', short: 'Proposed System', routing: 'pred', safety: 'ledger', predictive: true },
];
export const MODE_MAP = Object.fromEntries(MODES.map((m) => [m.id, m]));

export const PRESETS = [
  { label: 'Low Traffic (Calm)', value: 15 },
  { label: 'Medium Traffic (Rising)', value: 50 },
  { label: 'High Traffic Spike (Surge)', value: 100 },
];

export const SPEEDS = [
  { label: 'Slow 0.5x', value: 0.5 },
  { label: 'Normal 1x', value: 1.0 },
  { label: 'Fast 2x', value: 2.0 },
];

let pid = 0;
export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
export const intensityToRate = (v) => 0.8 + (v / 100) * 5.55;
export const capacityRps = (s) => (s.slotsCount / 0.9) * RPS_SCALE;

export function trafficRegime(intensity) {
  if (intensity >= 75) return 'surge';
  if (intensity > 30) return 'rising';
  return 'calm';
}

export function newModeStats(tested = false) {
  return {
    tested,
    completed: 0,
    latSum: 0,
    latN: 0,
    runTime: 0,
    jamTime: 0,
    peakJam: false,
    crashes: 0,
    dups: 0,
    dupBlocked: 0,
    orphaned: 0,
    healed: 0,
  };
}

function makeAllModeStats(activeMode) {
  const obj = {};
  for (const m of MODES) obj[m.id] = newModeStats(m.id === activeMode);
  return obj;
}

function makeServer(spec) {
  return {
    ...spec,
    id: spec.name,
    slots: Array.from({ length: spec.slotsCount }, () => null),
    queue: [],
    enroute: 0,
    completed: 0,
    crashAt: -100,
    jammed: false,
  };
}

export function createSim() {
  const rate = intensityToRate(15);
  const initialMode = 'proposed';
  return {
    time: 0,
    paused: false,
    speed: 0.5, // Default: Slow 0.5x for effortless step-by-step viewing
    intensity: 15,
    rate,
    targetRate: rate,
    forecastRate: rate,
    forecastRps: rate * RPS_SCALE,
    alpha: 0,
    mode: initialMode,
    servers: SERVER_POOL.slice(0, 3).map(makeServer),
    weights: {},
    packets: [], // request orbs (Client->GW, GW->Server, or Server->Server drain)
    infraPulses: [], // animated pulses between GW <-> Redis, GW -> PG, Server -> PG, Reconciler <-> PG
    signals: [], // rectangular XGBoost forecast tags gliding down vertical control beam
    pings: [],
    pendingRetries: [],
    emitTimer: 0.35,
    signalTimer: 0.4,
    rrCursor: 0,
    keySeq: 8400,
    recent: [],
    lastRouted: 'Server-1',
    lastKeyNum: 8400,
    emitted: 0,
    retries: 0,
    modeStats: makeAllModeStats(initialMode),
    // Live status displays inside the 3 separate bottom nodes
    redisState: { status: 'Idle · Ready to check IDs', tone: 'idle', lastKey: null, until: 0 },
    pgRows: [], // [{ key, status: 'PENDING'|'COMMITTED'|'LOST', worker, stuck?: bool }]
    reconcilerState: { status: 'Idle · Monitoring PENDING rows', tone: 'idle', healingKey: null, until: 0 },
    incident: null,
    recoveryNotice: null,
    // Live Decision Breakdown snapshot shown inside the Gateway card
    decisionSnapshot: {
      chosenId: 'Server-1',
      scores: [], // [{ id, short, active, weight, score }]
      summary: 'Calm traffic · Balanced routing',
    },
  };
}

export const curStats = (sim) => sim.modeStats[sim.mode];
export const inflightOf = (s) => s.queue.length + s.enroute + s.slots.filter(Boolean).length;
export const busyOf = (s) => s.slots.filter(Boolean).length;

export function topCapacityServer(sim) {
  let best = sim.servers[0];
  for (const s of sim.servers) {
    if ((sim.weights[s.id] || 0) > (sim.weights[best.id] || 0)) best = s;
  }
  return best;
}

function computeWeights(sim) {
  const m = MODE_MAP[sim.mode];
  const n = sim.servers.length;
  const w = {};
  if (m.routing === 'pred') {
    const sum = sim.servers.reduce((acc, s) => acc + s.burstPriority, 0);
    sim.servers.forEach((s) => {
      const calmW = 1 / n;
      const burstW = s.burstPriority / sum;
      w[s.id] = calmW * (1 - sim.alpha) + burstW * sim.alpha;
    });
  } else if (m.routing === 'rr') {
    sim.servers.forEach((s) => (w[s.id] = 1 / n));
  } else {
    const counts = {};
    sim.recent.forEach((id) => (counts[id] = (counts[id] || 0) + 1));
    const total = sim.recent.length;
    sim.servers.forEach((s) => (w[s.id] = total ? (counts[s.id] || 0) / total : 1 / n));
  }
  sim.weights = w;
}

// Compute live per-server scores so the Gateway's Live Decision Breakdown is always exact
export function computeDecisionSnapshot(sim, chosenId = null) {
  const m = MODE_MAP[sim.mode];
  const scores = sim.servers.map((s) => {
    const active = inflightOf(s);
    const weight = Math.max(sim.weights[s.id] || 1 / sim.servers.length, 0.01);
    const score = m.routing === 'lc' ? active : active / weight;
    return {
      id: s.id,
      short: s.name.replace('Server-', 'S'),
      active,
      weight,
      score,
    };
  });

  let bestId = chosenId;
  if (!bestId) {
    if (m.routing === 'rr') {
      bestId = sim.servers[sim.rrCursor % sim.servers.length].id;
    } else {
      let bestVal = Infinity;
      for (const sc of scores) {
        const cmp = m.routing === 'lc' ? sc.active : (sc.active + 1) / sc.weight;
        if (cmp < bestVal) {
          bestVal = cmp;
          bestId = sc.id;
        }
      }
    }
  }

  let summary;
  if (m.routing === 'pred') {
    summary = `Lowest load score → Routing to ${bestId}`;
  } else if (m.routing === 'lc') {
    summary = `Fewest active requests → Routing to ${bestId}`;
  } else {
    summary = `Blind turn-by-turn → Next: ${bestId}`;
  }

  sim.decisionSnapshot = { chosenId: bestId, scores, summary };
  return sim.decisionSnapshot;
}

function addInfraPulse(sim, from, to, label, tone, duration = 0.85, extra = {}) {
  if (sim.infraPulses.length > 16) sim.infraPulses.shift();
  sim.infraPulses.push({
    id: ++pid,
    from, // 'gw' | 'redis' | 'pg' | 'reconciler' | serverId
    to, // 'gw' | 'redis' | 'pg' | 'reconciler'
    label,
    tone, // 'blue' | 'amber' | 'emerald' | 'rose'
    t: 0,
    duration,
    ...extra,
  });
}

function upsertPgRow(sim, key, status, worker, stuck = false) {
  const idx = sim.pgRows.findIndex((r) => r.key === key);
  const row = { key, status, worker, stuck, updatedAt: sim.time };
  if (idx >= 0) sim.pgRows[idx] = row;
  else sim.pgRows.unshift(row);
  // Always keep stuck PENDING rows visible; cap at 3 rows
  const stuckRows = sim.pgRows.filter((r) => r.stuck);
  const normalRows = sim.pgRows.filter((r) => !r.stuck);
  sim.pgRows = [...stuckRows, ...normalRows].slice(0, 3);
}

export function route(sim) {
  const m = MODE_MAP[sim.mode];
  const servers = sim.servers;
  const n = servers.length;
  let chosen = servers[0];

  if (m.routing === 'rr') {
    chosen = servers[sim.rrCursor % n];
    sim.rrCursor = (sim.rrCursor + 1) % n;
  } else if (m.routing === 'lc') {
    let best = Infinity;
    for (let k = 0; k < n; k++) {
      const s = servers[(sim.rrCursor + k) % n];
      const inf = inflightOf(s);
      if (inf < best) {
        best = inf;
        chosen = s;
      }
    }
    sim.rrCursor = (sim.rrCursor + 1) % n;
  } else {
    let best = Infinity;
    for (let k = 0; k < n; k++) {
      const s = servers[(sim.rrCursor + k) % n];
      const wt = Math.max(sim.weights[s.id] || 0.01, 0.01);
      const score = (inflightOf(s) + 1) / wt;
      if (score < best) {
        best = score;
        chosen = s;
      }
    }
    sim.rrCursor = (sim.rrCursor + 1) % n;
  }

  sim.recent.push(chosen.id);
  if (sim.recent.length > 60) sim.recent.shift();
  sim.lastRouted = chosen.name;
  computeDecisionSnapshot(sim, chosen.id);
  return chosen;
}

function makeSignalLabel(sim) {
  const top = topCapacityServer(sim);
  const topPct = Math.round((sim.weights[top.id] || 0.7) * 100);
  if (sim.alpha >= 0.7) return { text: `Forecast: Surge Ahead → Shift ${topPct}% to ${top.name}`, tone: 'surge' };
  if (sim.alpha >= 0.2) return { text: `Forecast: Rising Load → Shift ${topPct}% to ${top.name}`, tone: 'rising' };
  return { text: 'Forecast: Calm → Equal Split', tone: 'calm' };
}

export function emitForecastSignal(sim) {
  if (!MODE_MAP[sim.mode].predictive) return;
  const sig = makeSignalLabel(sim);
  if (sim.signals.length >= 2) sim.signals.shift();
  sim.signals.push({ id: ++pid, t: 0, text: sig.text, tone: sig.tone });
}

function spawnClientPacket(sim, kind = 'normal', keyNum = null) {
  const num = keyNum || ++sim.keySeq;
  const isSurge = kind === 'surge';
  sim.packets.push({
    id: ++pid,
    keyNum: num,
    key: `#${num}`,
    kind, // 'normal' | 'surge' | 'retry' | 'duplicate'
    phase: 'toGw',
    t: 0,
    created: sim.time,
    serverId: null,
    fromServerId: null,
    batchSize: isSurge ? 10 : 1,
    sharePct: null,
    badgeText: kind === 'normal' ? `#${num}` : null,
    orbRadius: isSurge ? 13 : kind === 'retry' || kind === 'duplicate' ? 7 : 6,
  });
  sim.lastKeyNum = num;
  if (kind !== 'retry' && kind !== 'duplicate') sim.emitted += isSurge ? 10 : 1;
}

// Handles Gateway arrival: triggers Redis Check & PostgreSQL PENDING write pulses!
function handleGatewayArrival(sim, p) {
  const m = MODE_MAP[sim.mode];
  const st = curStats(sim);

  // 1) Duplicate Request Test or Retry check at Redis Lock!
  if (p.kind === 'duplicate') {
    if (m.safety !== 'none') {
      // Send check pulse GW -> Redis, then red bounce arrow Redis -> GW ("Blocked by Redis!")
      addInfraPulse(sim, 'gw', 'redis', `Check ${p.key}`, 'blue', 0.65, {
        onArrive: () => {
          sim.redisState = { status: `Blocked duplicate ${p.key}!`, tone: 'rose', lastKey: p.key, until: sim.time + 5 };
          addInfraPulse(sim, 'redis', 'gw', 'Blocked by Redis!', 'rose', 0.75);
          st.dupBlocked++;
          if (sim.incident && sim.incident.keyNum === p.keyNum) {
            sim.incident.resolved = true;
            sim.incident.outcome = 'blocked';
          }
        },
      });
      return []; // Blocked at Gateway by Redis — never reaches a server!
    } else {
      // No Redis Lock -> passes straight to a server and creates a duplicate booking!
      sim.redisState = { status: 'Disabled — Duplicate slipped through!', tone: 'rose', lastKey: p.key, until: sim.time + 5 };
      const target = route(sim);
      target.enroute += 1;
      p.serverId = target.id;
      p.phase = 'toSrv';
      p.t = 0;
      return [p];
    }
  }

  // 2) Client Retry after a crash
  if (p.kind === 'retry') {
    if (m.safety !== 'none') {
      addInfraPulse(sim, 'gw', 'redis', `Check Retry ${p.key}`, 'blue', 0.65, {
        onArrive: () => {
          sim.redisState = { status: `Retry ${p.key} blocked (Lock Held)`, tone: 'blue', lastKey: p.key, until: sim.time + 5 };
          addInfraPulse(sim, 'redis', 'gw', 'Blocked by Redis!', 'rose', 0.7);
          st.dupBlocked++;
        },
      });
      return []; // Blocked by Redis Lock so no duplicate execution happens!
    } else {
      const target = route(sim);
      target.enroute += 1;
      p.serverId = target.id;
      p.phase = 'toSrv';
      p.t = 0;
      return [p];
    }
  }

  // 3) Normal single request or Surge Batch: fire Redis Check + Postgres PENDING pulses
  if (m.safety !== 'none') {
    addInfraPulse(sim, 'gw', 'redis', `Checking ${p.key}`, 'blue', 0.65, {
      onArrive: () => {
        sim.redisState = { status: `ID ${p.key} OK · Locked`, tone: 'blue', lastKey: p.key, until: sim.time + 2.6 };
      },
    });
  }
  if (m.safety === 'ledger') {
    addInfraPulse(sim, 'gw', 'pg', 'Saved PENDING', 'amber', 0.85, {
      onArrive: () => {
        upsertPgRow(sim, p.key, 'PENDING', sim.lastRouted, false);
      },
    });
  }

  if (p.kind === 'surge') {
    return splitSurgeAtGateway(sim, p);
  }
  const target = route(sim);
  target.enroute += 1;
  p.serverId = target.id;
  p.phase = 'toSrv';
  p.t = 0;
  return [p];
}

function splitSurgeAtGateway(sim, surgePkt) {
  const m = MODE_MAP[sim.mode];
  const servers = sim.servers;
  const n = servers.length;
  const children = [];

  let shares;
  if (m.routing === 'rr') {
    shares = servers.map(() => 1 / n);
  } else if (m.routing === 'pred') {
    shares = servers.map((s) => Math.max(0.03, sim.weights[s.id] || 1 / n));
  } else {
    const inv = servers.map((s) => s.slotsCount / (1 + inflightOf(s)));
    const sum = inv.reduce((a, b) => a + b, 0);
    shares = inv.map((v) => v / sum);
  }
  const sSum = shares.reduce((a, b) => a + b, 0);
  shares = shares.map((v) => v / sSum);

  // Calibrated to exact server slot capacities (1 / 3 / 8 slots, SERVICE_TIME 1.8s, wave every 2.4s):
  //   Predictive (5% / 25% / 70% of 10): S1=1 (<=1 slot), S2=2 (<=3 slots), S3=7 (<=8 slots) -> ALL HEALTHY!
  //   Round-Robin (33% each of 9): S1=3 (>1 slot -> JAMS!), S2=3 (<=3), S3=3 (<=8)
  const totalWork = m.routing === 'rr' ? n * 3 : Math.max(10, Math.round(n * 3.3));
  let maxShareIdx = 0;

  servers.forEach((s, i) => {
    const share = shares[i];
    if (share > shares[maxShareIdx]) maxShareIdx = i;
    const pct = Math.round(share * 100);
    const units = Math.max(1, Math.round(share * totalWork));
    const orbRadius = clamp(4 + share * 13, 4.6, 13.5);
    s.enroute += units;
    children.push({
      id: ++pid,
      keyNum: surgePkt.keyNum,
      key: surgePkt.key,
      kind: 'split',
      phase: 'toSrv',
      t: 0,
      created: surgePkt.created,
      serverId: s.id,
      fromServerId: null,
      batchSize: units,
      sharePct: pct,
      badgeText: `${pct}% (${units})`,
      orbRadius,
    });
    sim.recent.push(s.id);
    if (sim.recent.length > 60) sim.recent.shift();
  });

  const topSrv = servers[maxShareIdx];
  sim.lastRouted = topSrv.name;
  computeDecisionSnapshot(sim, topSrv.id);
  return children;
}

// Visibly drain waiting packets directly from jammed Server-1 -> new or larger healthy server!
function drainJammedQueues(sim, reasonText, preferServerId = null) {
  const jammed = sim.servers.filter((s) => s.queue.length >= 2);
  if (!jammed.length) return;
  const targets = sim.servers
    .filter((s) => s.queue.length < 2)
    .sort((a, b) => {
      if (preferServerId && a.id === preferServerId) return -1;
      if (preferServerId && b.id === preferServerId) return 1;
      return b.slotsCount - a.slotsCount;
    });
  if (!targets.length) return;

  let moved = 0;
  for (const src of jammed) {
    while (src.queue.length > 0) {
      const pkt = src.queue.pop();
      const dst = targets[moved % targets.length];
      dst.enroute += 1;
      sim.packets.push({
        id: ++pid,
        keyNum: pkt.keyNum,
        key: pkt.key,
        kind: 'drain',
        phase: 'srvToSrv', // animates directly from jammed Server-1 -> healthy/new server!
        t: 0,
        created: pkt.created,
        fromServerId: src.id,
        serverId: dst.id,
        batchSize: 1,
        badgeText: 'Drained',
        orbRadius: 5.8,
      });
      moved++;
    }
    src.jammed = false;
  }

  if (moved > 0) {
    sim.recoveryNotice = {
      text: `${reasonText} — Draining ${moved} waiting packets from Server-1 to ${targets[0].name}!`,
      until: sim.time + 5.0,
    };
  }
}

function arriveAtServer(sim, p) {
  const s = sim.servers.find((x) => x.id === p.serverId);
  if (!s) {
    const target = route(sim);
    target.enroute += p.batchSize || 1;
    p.serverId = target.id;
    p.phase = 'toSrv';
    p.t = 0;
    return false;
  }
  const units = p.batchSize || 1;
  s.enroute = Math.max(0, s.enroute - units);
  const st = curStats(sim);

  // Unprotected Duplicate arrival
  if (p.kind === 'duplicate') {
    st.dups++;
    sim.pings.push({ id: ++pid, serverId: s.id, kind: 'dup', t: 0 });
    if (sim.incident && sim.incident.keyNum === p.keyNum) {
      sim.incident.resolved = true;
      sim.incident.outcome = 'duplicate';
    }
    s.queue.unshift({ keyNum: p.keyNum, key: p.key, kind: 'duplicate', created: p.created, arrived: sim.time });
    return true;
  }

  // Unprotected Crash Retry arrival
  if (p.kind === 'retry') {
    st.dups++;
    sim.pings.push({ id: ++pid, serverId: s.id, kind: 'dup', t: 0 });
    s.queue.unshift({ keyNum: p.keyNum, key: p.key, kind: 'retry', created: p.created, arrived: sim.time });
    return true;
  }

  for (let u = 0; u < units; u++) {
    const entry = { keyNum: p.keyNum, key: p.key, kind: 'normal', created: p.created, arrived: sim.time };
    if (s.queue.length < 14) s.queue.push(entry);
  }
  return true;
}

function completeAtServer(sim, s, pkt) {
  const st = curStats(sim);
  const m = MODE_MAP[sim.mode];
  s.completed++;
  st.completed++;
  st.latSum += sim.time - pkt.arrived;
  st.latN++;
  sim.pings.push({ id: ++pid, serverId: s.id, kind: 'done', t: 0 });

  // In Proposed mode, show a green pulse from Server -> PostgreSQL updating row to COMMITTED
  if (m.safety === 'ledger') {
    // Only emit a visual commit pulse if not flooding pulses
    if (sim.infraPulses.filter((x) => x.tone === 'emerald' && x.to === 'pg').length < 2) {
      addInfraPulse(sim, s.id, 'pg', 'COMMITTED', 'emerald', 0.9, {
        onArrive: () => upsertPgRow(sim, pkt.key, 'COMMITTED', s.name, false),
      });
    } else {
      upsertPgRow(sim, pkt.key, 'COMMITTED', s.name, false);
    }
  }
}

// =============================================================================================
// MAIN SIMULATION STEP (scales smoothly with sim.speed = 0.5 | 1.0 | 2.0)
// =============================================================================================
export function step(sim, rawDt) {
  if (sim.paused) return;
  const dt = rawDt * sim.speed;
  sim.time += dt;
  const m = MODE_MAP[sim.mode];
  const st = curStats(sim);
  st.tested = true;

  if (sim.recoveryNotice && sim.time > sim.recoveryNotice.until) sim.recoveryNotice = null;
  if (sim.redisState.until && sim.time > sim.redisState.until) {
    sim.redisState = { status: m.safety === 'none' ? 'Disabled in this mode' : 'Idle · Ready to check IDs', tone: 'idle', lastKey: null, until: 0 };
  }
  if (sim.reconcilerState.until && sim.time > sim.reconcilerState.until) {
    sim.reconcilerState = { status: m.safety === 'ledger' ? 'Idle · Watching PENDING rows' : 'Disabled in this mode', tone: 'idle', healingKey: null, until: 0 };
  }

  // Forecast & weights
  sim.targetRate = intensityToRate(sim.intensity);
  sim.rate += (sim.targetRate - sim.rate) * Math.min(1, dt * 0.9);
  sim.forecastRate += (sim.targetRate - sim.forecastRate) * Math.min(1, dt * 2.6);
  sim.forecastRps = sim.forecastRate * RPS_SCALE + Math.sin(sim.time * 0.8) * 1.2;
  sim.alpha = clamp((sim.forecastRps - BURST_LOW) / (BURST_HIGH - BURST_LOW), 0, 1);
  computeWeights(sim);
  computeDecisionSnapshot(sim, sim.decisionSnapshot.chosenId);

  // Fewer, well-spaced requests so every packet and calculation is easy to follow!
  const regime = trafficRegime(sim.intensity);
  sim.emitTimer -= dt;
  if (sim.emitTimer <= 0) {
    if (regime === 'surge') {
      spawnClientPacket(sim, 'surge');
      sim.emitTimer = 2.4; // at 0.5x = 4.8s real time between surge batches
    } else if (regime === 'rising') {
      spawnClientPacket(sim, 'normal');
      sim.emitTimer = 1.1;
    } else {
      spawnClientPacket(sim, 'normal');
      sim.emitTimer = 1.55; // at 0.5x = 3.1s real time between calm individual requests
    }
  }

  // Pending retries / duplicates
  sim.pendingRetries = sim.pendingRetries.filter((r) => {
    if (sim.time >= r.at) {
      spawnClientPacket(sim, r.kind, r.keyNum);
      if (r.kind === 'retry') sim.retries++;
      return false;
    }
    return true;
  });

  // XGBoost rectangular forecast tags
  if (m.predictive) {
    sim.signalTimer -= dt;
    if (sim.signalTimer <= 0) {
      emitForecastSignal(sim);
      sim.signalTimer = 3.8;
    }
  } else {
    sim.signals = [];
  }
  sim.signals.forEach((sg) => (sg.t += dt / 1.9));
  sim.signals = sim.signals.filter((sg) => sg.t < 1);

  // Move infra pulses (GW <-> Redis, GW -> PG, Server -> PG, Reconciler <-> PG)
  const keepPulses = [];
  for (const pl of sim.infraPulses) {
    pl.t += dt / pl.duration;
    if (pl.t >= 1) {
      if (pl.onArrive) pl.onArrive();
    } else {
      keepPulses.push(pl);
    }
  }
  sim.infraPulses = keepPulses;

  // Move request packets
  const keepPkts = [];
  for (const p of sim.packets) {
    const legDuration = p.phase === 'toGw' ? 1.15 : p.phase === 'srvToSrv' ? 1.1 : 1.45;
    p.t += dt / legDuration;
    if (p.t >= 1) {
      if (p.phase === 'toGw') {
        keepPkts.push(...handleGatewayArrival(sim, p));
      } else if (!arriveAtServer(sim, p)) {
        keepPkts.push(p);
      }
    } else {
      keepPkts.push(p);
    }
  }
  sim.packets = keepPkts;

  // Servers execute packets inside static request slots
  let anyJam = false;
  for (const s of sim.servers) {
    for (let k = 0; k < s.slots.length; k++) {
      const slot = s.slots[k];
      if (slot) {
        slot.rem -= dt;
        if (slot.rem <= 0) {
          completeAtServer(sim, s, slot.pkt);
          s.slots[k] = null;
        }
      }
      if (!s.slots[k] && s.queue.length) {
        const pkt = s.queue.shift();
        const total = SERVICE_TIME * (0.95 + Math.random() * 0.1);
        s.slots[k] = { pkt, rem: total, total };
      }
    }
    s.jammed = s.queue.length >= QUEUE_JAM;
    if (s.jammed) anyJam = true;
  }
  st.runTime += dt;
  if (anyJam) {
    st.jamTime += dt;
    st.peakJam = true;
  }

  sim.pings.forEach((p) => (p.t += dt / (p.kind === 'done' ? 0.7 : 2.0)));
  sim.pings = sim.pings.filter((p) => p.t < 1);

  // Crash Recovery sequence between PostgreSQL & Auto-Reconciler
  const inc = sim.incident;
  if (inc && inc.type === 'crash') {
    const elapsed = sim.time - inc.t0;
    if (inc.safety === 'ledger') {
      // Step 2: Reconciler sends sweep pulse to PostgreSQL to pick up stuck PENDING task
      if (inc.step === 1 && elapsed >= STEP_DURATION) {
        inc.step = 2;
        sim.reconcilerState = { status: `Sweeping stuck ${inc.key}...`, tone: 'amber', healingKey: inc.key, until: sim.time + 4 };
        addInfraPulse(sim, 'reconciler', 'pg', `Sweep ${inc.key}`, 'amber', 0.8, {
          onArrive: () => {
            sim.reconcilerState = { status: `Healing ${inc.key}...`, tone: 'emerald', healingKey: inc.key, until: sim.time + 4 };
            // Step 3: Reconciler processes & sends green COMMITTED pulse back to PostgreSQL!
            addInfraPulse(sim, 'reconciler', 'pg', 'COMMITTED — Healed!', 'emerald', 0.85, {
              onArrive: () => {
                if (!inc.healed) {
                  inc.healed = true;
                  inc.step = 3;
                  inc.outcome = 'healed';
                  st.healed++;
                  upsertPgRow(sim, inc.key, 'COMMITTED', 'Reconciler', false);
                  sim.reconcilerState = { status: `Healed ${inc.key} → COMMITTED!`, tone: 'emerald', healingKey: inc.key, until: sim.time + 6 };
                }
              },
            });
          },
        });
      }
    } else if (inc.safety === 'cache') {
      if (inc.step === 1 && elapsed >= STEP_DURATION) {
        inc.step = 2;
        if (!inc.orphanCounted) {
          inc.orphanCounted = true;
          inc.outcome = 'orphaned';
          st.orphaned++;
        }
      }
    } else {
      if (inc.step === 1 && elapsed >= STEP_DURATION) {
        inc.step = 2;
        if (!inc.orphanCounted) {
          inc.orphanCounted = true;
          inc.outcome = 'lost';
          st.orphaned++;
        }
      }
    }
  }
}

// =============================================================================================
// USER ACTIONS
// =============================================================================================
export function setIntensity(sim, val) {
  const prevRegime = trafficRegime(sim.intensity);
  sim.intensity = clamp(val, 0, 100);
  const nextRegime = trafficRegime(sim.intensity);
  if (nextRegime !== prevRegime) {
    sim.forecastRate = intensityToRate(sim.intensity);
    sim.forecastRps = sim.forecastRate * RPS_SCALE;
    sim.alpha = clamp((sim.forecastRps - BURST_LOW) / (BURST_HIGH - BURST_LOW), 0, 1);
    computeWeights(sim);
    computeDecisionSnapshot(sim);
    emitForecastSignal(sim);
    sim.signalTimer = 3.8;
    sim.emitTimer = 0.2;
  }
}

export function setSpeed(sim, val) {
  sim.speed = val;
}

export function sendDuplicate(sim) {
  const m = MODE_MAP[sim.mode];
  const keyNum = ++sim.keySeq;
  spawnClientPacket(sim, 'normal', keyNum);
  sim.pendingRetries.push({ at: sim.time + 0.55, keyNum, kind: 'duplicate' });
  sim.incident = {
    type: 'duplicate',
    keyNum,
    key: `#${keyNum}`,
    t0: sim.time,
    safety: m.safety,
    mode: sim.mode,
    resolved: false,
    outcome: null,
  };
}

export function crashServer(sim) {
  const m = MODE_MAP[sim.mode];
  const st = curStats(sim);
  const busyServers = sim.servers.filter((s) => busyOf(s) > 0);
  let s;
  let keyNum;
  if (busyServers.length) {
    busyServers.sort((a, b) => b.queue.length + busyOf(b) - (a.queue.length + busyOf(a)));
    s = busyServers[0];
    const k = s.slots.findIndex(Boolean);
    keyNum = s.slots[k].pkt.keyNum;
    s.slots[k] = null;
  } else {
    s = sim.servers[0];
    keyNum = ++sim.keySeq;
  }
  s.crashAt = sim.time;
  st.crashes++;
  sim.pings.push({ id: ++pid, serverId: s.id, kind: 'crash', t: 0 });

  // Immediately highlight stuck PENDING row inside PostgreSQL (if Ledger enabled)
  if (m.safety === 'ledger') {
    upsertPgRow(sim, `#${keyNum}`, 'PENDING', `${s.name} crashed`, true);
  }

  sim.incident = {
    type: 'crash',
    keyNum,
    key: `#${keyNum}`,
    server: s.name,
    t0: sim.time,
    step: 1,
    safety: m.safety,
    mode: sim.mode,
    outcome: null,
    healed: false,
    orphanCounted: false,
  };
  sim.pendingRetries.push({ at: sim.time + 0.5, keyNum, kind: 'retry' });
}

export function setMode(sim, mode) {
  if (mode === sim.mode) return;
  const wasJammed = sim.servers.some((s) => s.queue.length >= 2);
  sim.mode = mode;
  sim.modeStats[mode].tested = true;
  sim.recent = [];
  sim.rrCursor = 0;
  sim.incident = null;
  sim.infraPulses = [];
  computeWeights(sim);
  computeDecisionSnapshot(sim);

  const m = MODE_MAP[mode];
  if (m.predictive) emitForecastSignal(sim);
  if (wasJammed && m.routing !== 'rr') {
    drainJammedQueues(sim, `Switched to ${m.short}`);
  }
}

export function resetCounters(sim) {
  sim.modeStats = makeAllModeStats(sim.mode);
  sim.incident = null;
  sim.recoveryNotice = null;
  sim.pgRows = [];
}

export function addServer(sim) {
  if (sim.servers.length >= 5) return false;
  const spec = SERVER_POOL.find((p) => !sim.servers.some((s) => s.name === p.name));
  if (!spec) return false;
  sim.servers.push(makeServer(spec));
  computeWeights(sim);
  computeDecisionSnapshot(sim);
  drainJammedQueues(sim, `Added ${spec.name} (${spec.slotsCount} slots)`, spec.name);
  return true;
}

export function removeServer(sim) {
  if (sim.servers.length <= 2) return false;
  const s = sim.servers.pop();
  const orphans = [...s.queue, ...s.slots.filter(Boolean).map((x) => x.pkt)];
  orphans.forEach((pkt) => {
    const target = route(sim);
    target.enroute += 1;
    sim.packets.push({
      id: ++pid,
      keyNum: pkt.keyNum,
      key: pkt.key,
      kind: 'drain',
      phase: 'toSrv',
      t: 0.1,
      created: pkt.created,
      serverId: target.id,
      batchSize: 1,
      badgeText: 'Re-routed',
      orbRadius: 5.5,
    });
  });
  sim.recent = sim.recent.filter((id) => id !== s.id);
  computeWeights(sim);
  computeDecisionSnapshot(sim);
  return true;
}

export function avgLatencyMs(stats) {
  return stats && stats.tested && stats.latN ? (stats.latSum / stats.latN) * LATENCY_MS_SCALE : null;
}

"""
Phase 4 - NASA-HTTP replay benchmark across the 4 system configurations.

  1. Round-Robin                 : round_robin routing, no idempotency, no reconciler
  2. Least-Connections           : least_conn routing,  Redis lock cache only, no reconciler
  3. Barua & Kaiser (2024) Base  : XGBoost predictive routing, no idempotency, no reconciler
  4. Proposed System             : XGBoost predictive routing + idempotent ledger + reconciler

Workload: a 10-minute high-burst slice of NASA-HTTP (July 1995) replayed in real time with each
original request amplified K times so 5-second peaks reach ~350 RPS (temporal burst structure of
the trace is preserved, so the 5 s forecaster sees realistic dynamics; the gateway divides by K
before calling the model). Every logical request carries a unique Idempotency-Key; failed or
timed-out requests are retried up to 2 times with the SAME key. 10% deterministic mid-flight
crashes are injected identically in every configuration.

Usage:
  python run_test.py                     # full run: 600 s replay x 4 configs + throughput sweep
  python run_test.py --quick             # 120 s replay, short sweep (smoke test, ~12 min)
  python run_test.py --configs proposed  # single configuration
"""
import argparse
import asyncio
import json
import os
import random
import sys
import time
from typing import Dict, List

import httpx
import numpy as np
import pandas as pd

HERE = os.path.dirname(os.path.abspath(__file__))
PER_SECOND = os.path.join(HERE, "..", "predictor", "data", "per_second.csv.gz")

CONFIGS = [
    dict(id="rr", label="Round-Robin", routing_mode="round_robin", idempotency="none", reconciler=False),
    dict(id="lc", label="Least-Connections", routing_mode="least_conn", idempotency="cache", reconciler=False),
    dict(id="base", label="Barua & Kaiser (2024) Base", routing_mode="predictive", idempotency="none", reconciler=False),
    dict(id="proposed", label="Proposed System", routing_mode="predictive", idempotency="ledger", reconciler=True),
]


# ------------------------------------------------------------------------------------------
# Workload construction
# ------------------------------------------------------------------------------------------
def load_trace():
    if not os.path.exists(PER_SECOND):
        sys.exit(f"Missing {PER_SECOND}. Run predictor/prepare_data.py first.")
    df = pd.read_csv(PER_SECOND, parse_dates=["ts"], index_col="ts")
    full = pd.date_range(df.index.min(), df.index.max(), freq="1s")
    return df.reindex(full, fill_value=0)


def select_burst_slice(sec: pd.DataFrame, duration: int):
    """Pick the `duration`-second slice with the highest (mean x std) of 5 s counts = busy AND bursty."""
    c5 = sec["requests"].resample("5s").sum()
    w = max(2, duration // 5)
    score = c5.rolling(w).mean() * c5.rolling(w).std()
    score.iloc[: w + 12] = np.nan  # need 60 s of history before the slice
    end = score.idxmax()
    start = end - pd.Timedelta(seconds=duration - 5)
    return start, start + pd.Timedelta(seconds=duration)


def build_events(sec, start, end, target_peak, seed):
    sl = sec.loc[start : end - pd.Timedelta(seconds=1)]
    c5_rps = sl["requests"].resample("5s").sum() / 5.0
    K = target_peak / max(c5_rps.max(), 1e-9)
    rng = random.Random(seed)
    events = []
    for i, (ts, row) in enumerate(sl.iterrows()):
        exact = row["requests"] * K
        n = int(exact) + (1 if rng.random() < exact - int(exact) else 0)
        avg_b = float(row["bytes"]) / row["requests"] if row["requests"] else 0.0
        epoch = int(ts.value // 10**9)
        for _ in range(n):
            events.append((i + rng.random(), epoch, avg_b))
    events.sort(key=lambda e: e[0])
    per_sec_rate = (sl["requests"].values * K).astype(float)
    # forecaster context: 12 windows preceding the slice, in live units
    pre = sec.loc[start - pd.Timedelta(seconds=60) : start - pd.Timedelta(seconds=1)]
    pre5 = pre["requests"].resample("5s").sum()
    pre_bytes = pre["bytes"].resample("5s").sum()
    seed_hist = {
        "history": [float(x * K) for x in pre5.values[-12:]],
        "avg_bytes_prev": float(pre_bytes.values[-1] / pre5.values[-1]) if pre5.values[-1] else 0.0,
        "trace_ts": int(start.value // 10**9),
    }
    info = {
        "nasa_slice_start": str(start),
        "nasa_slice_end": str(end),
        "amplification_K": K,
        "logical_requests": len(events),
        "mean_rps": len(events) / max(1, len(sl)),
        "peak_5s_rps": float(c5_rps.max() * K),
        "min_5s_rps": float(c5_rps.min() * K),
        "p50_5s_rps": float(np.percentile(c5_rps * K, 50)),
    }
    return events, per_sec_rate, seed_hist, info


def constant_rate_events(rate, seconds, seed):
    rng = random.Random(seed)
    t, events = 0.0, []
    while True:
        t += rng.expovariate(rate)
        if t >= seconds:
            break
        events.append((t, None, 3000.0))
    return events


# ------------------------------------------------------------------------------------------
# Load generator
# ------------------------------------------------------------------------------------------
async def send_logical(client, url, key, payload, timeout, retries, rec, t_sched_abs, loop):
    t_start = loop.time()
    first_latency = None
    outcome, status, worker = "failed", None, None
    attempts = 0
    for attempt in range(1, retries + 2):
        attempts = attempt
        a0 = loop.time()
        try:
            # httpx-native timeouts (cancelling via asyncio.wait_for can wedge httpcore's pool)
            r = await client.post(url, json=payload, headers={"Idempotency-Key": key, "X-Attempt": str(attempt)})
            status = r.status_code
            worker = r.headers.get("x-routed-worker")
            if first_latency is None:
                first_latency = loop.time() - a0
            if status in (200, 201):
                outcome = "success"
                break
            if status == 202:
                outcome = "accepted"
                break
            if status == 409:
                outcome = "deduplicated"
                break
            if 400 <= status < 500:
                outcome = "rejected"
                break
            outcome = "failed"  # 5xx -> retry
        except (asyncio.TimeoutError, httpx.TimeoutException):
            status = "timeout"
            if first_latency is None:
                first_latency = timeout
            outcome = "failed"
        except httpx.HTTPError as e:
            status = type(e).__name__
            if first_latency is None:
                first_latency = loop.time() - a0
            outcome = "failed"
        if attempt <= retries:
            await asyncio.sleep(0.1 * (2 ** (attempt - 1)) + random.random() * 0.05)
    t_end = loop.time()
    rec.update(
        start_lag_ms=(t_start - t_sched_abs) * 1000,
        first_attempt_ms=(first_latency or 0) * 1000,
        e2e_ms=(t_end - t_start) * 1000,
        attempts=attempts,
        outcome=outcome,
        last_status=str(status),
        worker=worker,
        done_at=t_end,
    )


async def run_load(gateway, events, timeout, retries, key_prefix, max_conn=2000):
    url = f"{gateway}/api/reserve"
    loop = asyncio.get_running_loop()
    limits = httpx.Limits(max_connections=max_conn, max_keepalive_connections=max_conn)
    records: List[Dict] = []
    async with httpx.AsyncClient(limits=limits, timeout=httpx.Timeout(timeout)) as client:
        tasks = []
        t0 = loop.time() + 0.5
        for i, (t_off, trace_ts, avg_b) in enumerate(events):
            delay = t0 + t_off - loop.time()
            if delay > 0:
                await asyncio.sleep(delay)
            key = f"{key_prefix}-{i:07d}"
            payload = {"item": "flight", "amount": 100 + (i % 400), "user": f"u{i % 5000}", "bytes": avg_b}
            if trace_ts is not None:
                payload["trace_ts"] = trace_ts
            rec = {"key": key, "sched_s": t_off}
            records.append(rec)
            tasks.append(asyncio.create_task(send_logical(client, url, key, payload, timeout, retries, rec, t0 + t_off, loop)))
        await asyncio.gather(*tasks)
        for r in records:
            r["done_s"] = r.pop("done_at") - t0
    return records


# ------------------------------------------------------------------------------------------
# Admin helpers
# ------------------------------------------------------------------------------------------
def admin(gateway, method, path, **kw):
    with httpx.Client(timeout=30) as c:
        r = c.request(method, f"{gateway}{path}", **kw)
        r.raise_for_status()
        return r.json()


def configure(gateway, cfg, chaos, scale):
    admin(
        gateway,
        "POST",
        "/admin/config",
        json=dict(
            routing_mode=cfg["routing_mode"],
            idempotency=cfg["idempotency"],
            reconciler=cfg["reconciler"],
            chaos_rate=chaos,
            forecast_scale=scale,
        ),
    )
    time.sleep(2.5)  # workers poll the shared config every 1 s
    admin(gateway, "POST", "/admin/reset")


def pct(a, q):
    return float(np.percentile(a, q)) if len(a) else float("nan")


def summarize(records, per_sec_rate, duration):
    df = pd.DataFrame(records)
    good = df["outcome"].isin(["success", "accepted"])
    lat = df["e2e_ms"].values
    # burst peaks = seconds whose offered load is in the top 20%
    thr = np.percentile(per_sec_rate, 80) if len(per_sec_rate) else 0
    sec_idx = df["sched_s"].astype(int).clip(0, max(0, len(per_sec_rate) - 1))
    peak_mask = per_sec_rate[sec_idx.values] >= thr if len(per_sec_rate) else np.zeros(len(df), bool)
    peak_lat = lat[peak_mask]
    return {
        "requests": int(len(df)),
        "success_pct": 100 * float(good.mean()),
        "deduplicated_pct": 100 * float((df["outcome"] == "deduplicated").mean()),
        "failed_pct": 100 * float((df["outcome"] == "failed").mean()),
        "retry_pct": 100 * float((df["attempts"] > 1).mean()),
        "p50_ms": pct(lat, 50),
        "p95_ms": pct(lat, 95),
        "p99_ms": pct(lat, 99),
        "peak_p95_ms": pct(peak_lat, 95),
        "peak_p99_ms": pct(peak_lat, 99),
        "first_attempt_p99_ms": pct(df["first_attempt_ms"].values, 99),
        "goodput_rps": float(good.sum()) / duration,
        "max_client_lag_ms": float(df["start_lag_ms"].max()),
        "worker_share": df["worker"].value_counts(normalize=True).round(4).to_dict(),
    }


# ------------------------------------------------------------------------------------------
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--gateway", default="http://localhost:8080")
    ap.add_argument("--duration", type=int, default=600)
    ap.add_argument("--target-peak", type=float, default=350.0)
    ap.add_argument("--timeout", type=float, default=2.0, help="client timeout per attempt (s)")
    ap.add_argument("--retries", type=int, default=2)
    ap.add_argument("--chaos", type=float, default=0.10)
    ap.add_argument("--configs", default="rr,lc,base,proposed")
    ap.add_argument("--drain", type=float, default=12.0, help="seconds to wait for in-flight work + reconciler")
    ap.add_argument("--no-sweep", action="store_true")
    ap.add_argument("--sweep-rates", default="100,200,300,400,500")
    ap.add_argument("--sweep-step", type=int, default=20)
    ap.add_argument("--seed", type=int, default=42)
    ap.add_argument("--quick", action="store_true")
    ap.add_argument("--out", default=os.path.join(HERE, "results"))
    args = ap.parse_args()
    if args.quick:
        args.duration, args.sweep_step = 120, 8

    os.makedirs(os.path.join(args.out, "raw"), exist_ok=True)
    selected = [c for c in CONFIGS if c["id"] in args.configs.split(",")]

    health = admin(args.gateway, "GET", "/health")
    print(f"[bench] gateway OK: {health}")

    sec = load_trace()
    start, end = select_burst_slice(sec, args.duration)
    events, per_sec_rate, seed_hist, info = build_events(sec, start, end, args.target_peak, args.seed)
    K = info["amplification_K"]
    print(
        f"[bench] NASA slice {info['nasa_slice_start']} -> {info['nasa_slice_end']} | K={K:.1f} | "
        f"{info['logical_requests']:,} logical requests | mean {info['mean_rps']:.0f} RPS | "
        f"5s-peak {info['peak_5s_rps']:.0f} RPS | 5s-min {info['min_5s_rps']:.0f} RPS"
    )
    pd.DataFrame({"second": np.arange(len(per_sec_rate)), "offered_rps": per_sec_rate}).to_csv(
        os.path.join(args.out, "raw", "workload_profile.csv"), index=False
    )

    summary_path = os.path.join(args.out, "run_summary.json")
    summary = {"workload": info, "params": vars(args), "configs": {}}
    if os.path.exists(summary_path):  # keep results of configs not re-run
        with open(summary_path) as fh:
            old = json.load(fh)
        summary["configs"] = old.get("configs", {})

    # ---------------- main replay -------------------------------------------------------
    for cfg in selected:
        print(f"\n[bench] === {cfg['label']} ({cfg['routing_mode']}, idempotency={cfg['idempotency']}, "
              f"reconciler={cfg['reconciler']}) ===")
        configure(args.gateway, cfg, args.chaos, K)
        admin(args.gateway, "POST", "/admin/seed_history", json=seed_hist)
        t0 = time.time()
        records = asyncio.run(run_load(args.gateway, events, args.timeout, args.retries, "req"))
        print(f"[bench] replay done in {time.time()-t0:.0f}s; draining {args.drain:.0f}s for reconciler...")
        router = admin(args.gateway, "GET", "/admin/router?log=1")
        time.sleep(args.drain)
        stats = admin(args.gateway, "GET", f"/admin/stats?expected={len(events)}")
        s = summarize(records, per_sec_rate, args.duration)
        pd.DataFrame(records).to_csv(os.path.join(args.out, "raw", f"{cfg['id']}_requests.csv"), index=False)
        with open(os.path.join(args.out, "raw", f"{cfg['id']}_router.json"), "w") as fh:
            json.dump(router, fh, indent=1)
        summary["configs"][cfg["id"]] = {"config": cfg, "client": s, "consistency": stats,
                                         "routed": router.get("routed")}
        print(
            f"[bench] p95={s['p95_ms']:.0f}ms p99={s['p99_ms']:.0f}ms peak-p99={s['peak_p99_ms']:.0f}ms "
            f"success={s['success_pct']:.2f}% goodput={s['goodput_rps']:.0f}rps | "
            f"dup={stats['duplicate_pct']:.2f}% orphaned={stats['orphaned_pct']:.2f}% "
            f"crashes={stats['chaos_crashes']} reconciled={stats['ledger_reconciled']}"
        )
        with open(summary_path, "w") as fh:
            json.dump(summary, fh, indent=2)

    # ---------------- throughput sweep (chaos off: measures pure idempotency overhead) ---
    if not args.no_sweep:
        rates = [float(r) for r in args.sweep_rates.split(",")]
        sweep_path = os.path.join(args.out, "throughput_sweep.csv")
        rows = []
        if os.path.exists(sweep_path):
            prev = pd.read_csv(sweep_path)
            rows = prev[~prev["config"].isin([c["id"] for c in selected])].to_dict("records")
        for cfg in selected:
            print(f"\n[bench] --- throughput sweep: {cfg['label']} ---")
            configure(args.gateway, cfg, 0.0, K)
            for j, rate in enumerate(rates):
                ev = constant_rate_events(rate, args.sweep_step, args.seed + j)
                recs = asyncio.run(run_load(args.gateway, ev, args.timeout, args.retries, f"sw{j}"))
                d = pd.DataFrame(recs)
                good = d["outcome"].isin(["success", "accepted"])
                row = dict(
                    config=cfg["id"], label=cfg["label"], offered_rps=rate,
                    goodput_rps=float(good.sum()) / args.sweep_step,
                    success_pct=100 * float(good.mean()),
                    p95_ms=pct(d["e2e_ms"].values, 95), p99_ms=pct(d["e2e_ms"].values, 99),
                )
                rows.append(row)
                print(f"[bench] offered {rate:.0f} rps -> goodput {row['goodput_rps']:.0f} rps, "
                      f"p99 {row['p99_ms']:.0f} ms, success {row['success_pct']:.1f}%")
                time.sleep(2)
        pd.DataFrame(rows).to_csv(sweep_path, index=False)

    # ---------------- charts + table ----------------------------------------------------
    import make_charts

    make_charts.main(args.out)


if __name__ == "__main__":
    main()

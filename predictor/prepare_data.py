"""
Phase 1 - Dataset parsing & feature engineering.

Input : data/NASA_access_log_Jul95.gz   (Common Log Format)
Output: data/per_second.csv.gz          (ts, requests, bytes) - used by the benchmark replay
        data/features_5s.csv            (window features + target) - used by train_model.py

Usage: python prepare_data.py [--log data/NASA_access_log_Jul95.gz]
"""
import argparse
import gzip
import os
import time

import numpy as np
import pandas as pd

from features import FEATURES, TARGET, WINDOW_SECONDS, build_frame_features

HERE = os.path.dirname(os.path.abspath(__file__))
OUTAGE_MIN_WINDOWS = 720  # >= 1 hour of consecutive empty 5 s windows = server outage, not real traffic


def parse_log(path):
    ts_list, bytes_list = [], []
    bad = 0
    opener = gzip.open if path.endswith(".gz") else open
    with opener(path, "rt", encoding="latin-1", errors="replace") as fh:
        for line in fh:
            lb = line.find("[")
            rb = line.find("]", lb + 1)
            if lb < 0 or rb < 0:
                bad += 1
                continue
            ts = line[lb + 1 : rb].split(" ", 1)[0]  # 01/Jul/1995:00:00:01  (local time, -0400)
            tail = line.rstrip().rsplit(" ", 1)
            b = tail[-1] if len(tail) == 2 else "-"
            ts_list.append(ts)
            bytes_list.append(int(b) if b.isdigit() else 0)
    print(f"[prepare] parsed {len(ts_list):,} requests ({bad} malformed lines skipped)")
    ts = pd.to_datetime(pd.Series(ts_list), format="%d/%b/%Y:%H:%M:%S", errors="coerce")
    df = pd.DataFrame({"ts": ts, "bytes": bytes_list}).dropna(subset=["ts"])
    return df


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--log", default=os.path.join(HERE, "data", "NASA_access_log_Jul95.gz"))
    ap.add_argument("--out-dir", default=os.path.join(HERE, "data"))
    args = ap.parse_args()

    t0 = time.time()
    raw = parse_log(args.log)

    # ---- 1-second series (for the benchmark replay) -----------------------
    per_sec = raw.groupby("ts").agg(requests=("bytes", "size"), bytes=("bytes", "sum"))
    per_sec.index.name = "ts"
    per_sec.to_csv(os.path.join(args.out_dir, "per_second.csv.gz"), compression="gzip")
    print(f"[prepare] per-second series: {len(per_sec):,} non-empty seconds")

    # ---- 5-second buckets (for the model) --------------------------------
    w = per_sec.resample(f"{WINDOW_SECONDS}s").sum()
    full_idx = pd.date_range(w.index.min(), w.index.max(), freq=f"{WINDOW_SECONDS}s")
    w = w.reindex(full_idx, fill_value=0)
    w.index.name = "ts"

    # Detect outages (e.g. the Jul 28 - Aug 1 hurricane gap) and exclude them.
    empty = (w["requests"] == 0).astype(int)
    run_id = (empty.diff().fillna(0) != 0).cumsum()
    run_len = empty.groupby(run_id).transform("sum")
    outage = (empty == 1) & (run_len >= OUTAGE_MIN_WINDOWS)
    print(f"[prepare] {len(w):,} windows, {int(outage.sum()):,} flagged as outage")

    feats = build_frame_features(w)
    # drop rows whose history (12 windows) or target touches an outage
    touch = outage.rolling(13, min_periods=1).max().astype(bool) | outage.shift(-1, fill_value=False)
    feats = feats[~touch].dropna(subset=FEATURES + [TARGET])
    feats.to_csv(os.path.join(args.out_dir, "features_5s.csv"))
    print(
        f"[prepare] wrote {len(feats):,} feature rows -> data/features_5s.csv "
        f"(mean={feats['rps_t'].mean():.2f} req/5s, max={feats['rps_t'].max():.0f}) in {time.time()-t0:.1f}s"
    )


if __name__ == "__main__":
    main()

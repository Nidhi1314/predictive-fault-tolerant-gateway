"""
Shared feature definitions for the short-horizon load predictor.

IMPORTANT: training (prepare_data.py / train_model.py) and serving (app.py)
both import from here so the feature vector is *identical* in both places.

Terminology: following the proposal, `rps_t` denotes the number of requests
that arrived in the 5-second window t (i.e. "requests per window"). The
target is `rps_t+1`, the request count of the *next* 5-second window.
"""
import math
from typing import List, Optional, Sequence

import numpy as np

WINDOW_SECONDS = 5
HISTORY_LEN = 12  # 12 x 5 s = 60 s of history needed to build one feature row

FEATURES: List[str] = [
    "rps_t",
    "rps_t-1",
    "rps_t-2",
    "rps_t-3",
    "rps_t-6",
    "roll_mean_30s",
    "roll_std_30s",
    "roll_mean_60s",
    "roll_std_60s",
    "avg_bytes_t-1",
    "hour_sin",
    "hour_cos",
]
TARGET = "rps_t+1"


def hour_encoding(hour: float):
    angle = 2.0 * math.pi * (hour % 24.0) / 24.0
    return math.sin(angle), math.cos(angle)


def build_frame_features(df):
    """Vectorised feature builder used for training.

    df: pandas DataFrame indexed by window-start timestamp with columns
        `requests` (count in window) and `bytes` (sum of bytes in window).
    Returns a DataFrame with FEATURES + TARGET columns (NaNs at the edges).
    """
    import pandas as pd

    r = df["requests"].astype(float)
    out = pd.DataFrame(index=df.index)
    out["rps_t"] = r
    for k in (1, 2, 3, 6):
        out[f"rps_t-{k}"] = r.shift(k)
    out["roll_mean_30s"] = r.rolling(6).mean()
    out["roll_std_30s"] = r.rolling(6).std(ddof=1)
    out["roll_mean_60s"] = r.rolling(12).mean()
    out["roll_std_60s"] = r.rolling(12).std(ddof=1)
    avg_bytes = (df["bytes"].astype(float) / r.replace(0, np.nan)).fillna(0.0)
    out["avg_bytes_t-1"] = avg_bytes.shift(1)
    hour = df.index.hour + df.index.minute / 60.0
    angle = 2.0 * np.pi * hour / 24.0
    out["hour_sin"] = np.sin(angle)
    out["hour_cos"] = np.cos(angle)
    out[TARGET] = r.shift(-1)
    return out


def vector_from_history(
    history: Sequence[float], avg_bytes_prev: float = 0.0, hour: Optional[float] = None
) -> List[float]:
    """Single-row feature builder used at serving time.

    history: request counts per 5 s window, oldest -> newest, newest = window t.
             If fewer than HISTORY_LEN values are given, the oldest is repeated.
    """
    h = [float(x) for x in history][-HISTORY_LEN:]
    if not h:
        h = [0.0]
    while len(h) < HISTORY_LEN:
        h.insert(0, h[0])
    a = np.asarray(h, dtype=float)
    last6 = a[-6:]
    if hour is None:
        import datetime as _dt

        now = _dt.datetime.now()
        hour = now.hour + now.minute / 60.0
    hs, hc = hour_encoding(hour)
    return [
        a[-1],
        a[-2],
        a[-3],
        a[-4],
        a[-7],
        float(last6.mean()),
        float(last6.std(ddof=1)),
        float(a.mean()),
        float(a.std(ddof=1)),
        float(avg_bytes_prev),
        hs,
        hc,
    ]

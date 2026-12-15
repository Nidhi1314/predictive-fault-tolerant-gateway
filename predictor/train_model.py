"""
Phase 1 - Train XGBoost short-horizon load predictor and compare with baselines.

Chronological split: first 80% of July for training, last 20% for test (no shuffling,
no look-ahead). Baselines: Simple Moving Average over the last 30 s (6 windows) and
naive persistence (next window = current window).

Outputs (predictor/models/):
  xgb_load_model.json            - trained model (loaded by app.py)
  model_meta.json                - feature list + metrics
  forecast_test_predictions.csv  - actual / xgb / sma on the test split (for fig1)
"""
import json
import os
import time

import numpy as np
import pandas as pd
import xgboost as xgb

from features import FEATURES, TARGET

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(HERE, "data", "features_5s.csv")
MODELS = os.path.join(HERE, "models")


def rmse(a, b):
    return float(np.sqrt(np.mean((np.asarray(a) - np.asarray(b)) ** 2)))


def mae(a, b):
    return float(np.mean(np.abs(np.asarray(a) - np.asarray(b))))


def main():
    os.makedirs(MODELS, exist_ok=True)
    df = pd.read_csv(DATA, index_col="ts", parse_dates=["ts"])
    split = int(len(df) * 0.8)
    train, test = df.iloc[:split], df.iloc[split:]
    print(f"[train] train={len(train):,} rows ({train.index.min()} -> {train.index.max()})")
    print(f"[train] test ={len(test):,} rows ({test.index.min()} -> {test.index.max()})")

    model = xgb.XGBRegressor(
        tree_method="hist",
        max_depth=6,
        n_estimators=150,
        learning_rate=0.1,
        subsample=0.9,
        colsample_bytree=0.9,
        objective="reg:squarederror",
        n_jobs=-1,
        random_state=42,
    )
    t0 = time.time()
    model.fit(train[FEATURES], train[TARGET])
    train_s = time.time() - t0

    y = test[TARGET].values
    pred_xgb = np.clip(model.predict(test[FEATURES]), 0, None)
    pred_sma = test["roll_mean_30s"].values
    pred_naive = test["rps_t"].values

    # inference latency for a single row (what the gateway poll costs)
    booster = model.get_booster()
    row = test[FEATURES].values[:1].astype(np.float32)
    for _ in range(50):
        booster.inplace_predict(row)
    t1 = time.perf_counter()
    for _ in range(1000):
        booster.inplace_predict(row)
    infer_ms = (time.perf_counter() - t1)  # total s for 1000 = ms per call

    metrics = {
        "xgboost": {"rmse": rmse(y, pred_xgb), "mae": mae(y, pred_xgb)},
        "moving_average_30s": {"rmse": rmse(y, pred_sma), "mae": mae(y, pred_sma)},
        "naive_persistence": {"rmse": rmse(y, pred_naive), "mae": mae(y, pred_naive)},
    }
    sma_rmse = metrics["moving_average_30s"]["rmse"]
    metrics["xgboost"]["rmse_improvement_vs_sma_pct"] = 100 * (sma_rmse - metrics["xgboost"]["rmse"]) / sma_rmse

    model.save_model(os.path.join(MODELS, "xgb_load_model.json"))
    importance = dict(zip(FEATURES, [float(v) for v in model.feature_importances_]))
    meta = {
        "features": FEATURES,
        "target": TARGET,
        "window_seconds": 5,
        "train_rows": len(train),
        "test_rows": len(test),
        "train_seconds": round(train_s, 3),
        "single_row_inference_ms": round(infer_ms, 4),
        "metrics": metrics,
        "feature_importance": importance,
        "params": {"tree_method": "hist", "max_depth": 6, "n_estimators": 150, "learning_rate": 0.1},
    }
    with open(os.path.join(MODELS, "model_meta.json"), "w") as fh:
        json.dump(meta, fh, indent=2)

    pd.DataFrame(
        {"actual": y, "xgboost": pred_xgb, "moving_average": pred_sma, "naive": pred_naive},
        index=test.index,
    ).to_csv(os.path.join(MODELS, "forecast_test_predictions.csv"))

    print(f"[train] fitted in {train_s:.2f}s; single-row inference = {infer_ms:.3f} ms")
    for name, m in metrics.items():
        print(f"[train] {name:<20} RMSE={m['rmse']:.3f}  MAE={m['mae']:.3f}")
    print(f"[train] XGBoost RMSE improvement over SMA: {metrics['xgboost']['rmse_improvement_vs_sma_pct']:.1f}%")
    print(f"[train] saved models/xgb_load_model.json, model_meta.json, forecast_test_predictions.csv")


if __name__ == "__main__":
    main()

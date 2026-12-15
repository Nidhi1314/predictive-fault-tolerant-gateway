"""
FastAPI forecast service.

POST /predict
  {
    "history": [c_{t-11}, ..., c_t],   # requests per 5 s window (live units), oldest -> newest
    "avg_bytes_prev": 3400.0,          # avg response bytes in window t-1 (optional)
    "hour": 14.5,                      # hour of day of window t (optional, defaults to now)
    "scale": 30.0                      # live traffic / NASA traffic amplification factor (optional)
  }
-> {"predicted_requests_next_window": ..., "predicted_rps": ..., "inference_ms": ...}

The model is trained on raw NASA-HTTP units, so live counts are divided by `scale`
before inference and the prediction is multiplied back. The Node.js gateway polls
this endpoint every 5 s in the background - live requests never wait on it.
"""
import json
import os
import time
from typing import List, Optional

import numpy as np
import xgboost as xgb
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

from features import FEATURES, WINDOW_SECONDS, vector_from_history

MODEL_DIR = os.environ.get("MODEL_DIR", os.path.join(os.path.dirname(os.path.abspath(__file__)), "models"))
MODEL_PATH = os.path.join(MODEL_DIR, "xgb_load_model.json")

app = FastAPI(title="BTP Load Predictor", version="1.0")
booster: Optional[xgb.Booster] = None
meta = {}


class PredictRequest(BaseModel):
    history: List[float]
    avg_bytes_prev: float = 0.0
    hour: Optional[float] = None
    scale: float = 1.0


@app.on_event("startup")
def load_model():
    global booster, meta
    if not os.path.exists(MODEL_PATH):
        print(f"[predictor] WARNING: {MODEL_PATH} not found - run train_model.py first. Falling back to SMA.")
        return
    booster = xgb.Booster()
    booster.load_model(MODEL_PATH)
    booster.set_param({"nthread": 1})
    meta_path = os.path.join(MODEL_DIR, "model_meta.json")
    if os.path.exists(meta_path):
        with open(meta_path) as fh:
            meta = json.load(fh)
    print(f"[predictor] loaded {MODEL_PATH}")


@app.get("/health")
def health():
    return {"ok": True, "model_loaded": booster is not None}


@app.get("/model")
def model_info():
    return meta


@app.post("/predict")
def predict(req: PredictRequest):
    if not req.history:
        raise HTTPException(400, "history must be non-empty")
    scale = req.scale if req.scale and req.scale > 0 else 1.0
    t0 = time.perf_counter()
    hist = [x / scale for x in req.history]
    vec = vector_from_history(hist, req.avg_bytes_prev, req.hour)
    if booster is not None:
        raw = float(booster.inplace_predict(np.asarray([vec], dtype=np.float32))[0])
        source = "xgboost"
    else:
        raw = float(np.mean(hist[-6:]))
        source = "sma_fallback"
    pred = max(0.0, raw) * scale
    return {
        "predicted_requests_next_window": pred,
        "predicted_rps": pred / WINDOW_SECONDS,
        "source": source,
        "inference_ms": (time.perf_counter() - t0) * 1000,
        "features": dict(zip(FEATURES, vec)),
    }

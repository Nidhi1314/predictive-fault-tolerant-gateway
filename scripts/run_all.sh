#!/usr/bin/env bash
# End-to-end pipeline: python env -> data -> model -> docker stack -> benchmark -> charts
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$(pwd)

if [[ ! -d .venv ]]; then
  python3 -m venv .venv
fi
source .venv/bin/activate
pip install -q --upgrade pip
pip install -q -r predictor/requirements.txt -r benchmark/requirements.txt

# Phase 1
bash predictor/download_data.sh
[[ -f predictor/data/features_5s.csv ]] || (cd predictor && python prepare_data.py)
[[ -f predictor/models/xgb_load_model.json ]] || (cd predictor && python train_model.py)

# Phase 2/3
docker compose up -d --build
echo "[run_all] waiting for gateway..."
for i in $(seq 1 60); do
  curl -sf http://localhost:8080/health >/dev/null && break
  sleep 2
done
curl -sf http://localhost:8000/health && echo

# Phase 4
cd benchmark
python run_test.py "$@"
echo "[run_all] results in $ROOT/benchmark/results/"

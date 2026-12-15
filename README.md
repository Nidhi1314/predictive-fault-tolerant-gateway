# Predictive Load Balancing & Fault-Tolerant API Gateway

> **Final Year B.Tech Project (2023BCS040)**  
> *Combining Short-Horizon XGBoost Traffic Forecasting with Effectively-Once Distributed State Processing*

A two-layer microservice gateway architecture that solves two real-world distributed systems failures at the same time:
1. **Tail-latency spikes (`p95`/`p99`) during sudden traffic bursts** — solved proactively by an **XGBoost 5-second traffic forecaster** that shifts traffic weights onto high-capacity workers *before* queues saturate.
2. **Duplicate bookings & lost/orphaned transactions when servers crash mid-request** — solved durably by an **Atomic Redis Lock + PostgreSQL Idempotent Ledger + Background Auto-Reconciler**.

---

## 1. The Problem

In real-world cloud microservices (such as travel booking or payment pipelines), traffic arrives in sudden bursts rather than steady streams, and worker nodes fail unexpectedly under load:

| Failure Mode | What Goes Wrong in Traditional Systems |
|---|---|
| **Reactive Load Balancing** (`Round-Robin`, `Least-Connections`) | Standard routers either split traffic blindly (`33% / 33% / 33%`) or react *only after* small worker queues are already saturated — causing severe `p95`/`p99` tail-latency spikes and cascading client timeouts. |
| **Client Retries + Mid-Flight Crashes** | When a worker crashes mid-transaction and the client automatically retries, systems without idempotency guarantees either **commit duplicate transactions** or leave **half-finished orphaned `PENDING` rows** in the database forever. |
| **Base Paper Gap** *(Barua & Kaiser, 2024)* | Integrates ensemble ML forecasting (`XGBoost` / `Random Forest`) to reduce peak response times, **but assumes every routed request completes cleanly** and omits crash recovery or retry deduplication. |

---

## 2. Our Two-Layer Solution

To fix both overload latency and failure-induced data corruption, the architecture separates traffic management into two coordinated layers *(full high-resolution diagrams also available in [docs/architecture_diagrams.pdf](docs/architecture_diagrams.pdf))*:

### Full System Architecture

```mermaid
flowchart LR
    C(["Client Traffic<br/>HTTP Requests + Unique ID"]) --> GW["Node.js API Gateway<br/>Reverse Proxy & Weighted Router"]

    subgraph AI["Layer 1: Predictive Routing"]
        XGB["Python XGBoost Predictor<br/>5-Second Load Forecast"]
        XGB -. "Polls Every 5s<br/>(0 ms live overhead)" .-> GW
    end

    subgraph Cluster["Heterogeneous Worker Cluster"]
        W1["Worker-1 (Small · 0.25 CPU)"]
        W2["Worker-2 (Medium · 0.50 CPU)"]
        W3["Worker-3 (Large · 1.00 CPU)"]
    end

    GW -- "5% in Surge" --> W1
    GW -- "25% in Surge" --> W2
    GW -- "70% in Surge" --> W3

    subgraph Safety["Layer 2: Fault-Tolerance & Recovery"]
        R[("Redis Lock<br/>Fast Duplicate Blocker")]
        PG[("PostgreSQL Ledger<br/>PENDING → COMMITTED")]
        REC["Auto-Reconciler<br/>Heals Crashed Tasks"]
        REC -- "Sweeps Every 3s" --> PG
    end

    GW <--> R
    GW --> PG
    W1 & W2 & W3 --> PG
```

### Layer 1 — Short-Horizon Predictive Load-Aware Router
- **Offline ML Model (`predictor/`):** An `XGBRegressor` trained chronologically on **1.89 million real HTTP requests** from the **July 1995 KSC-NASA HTTP Access Log** (476,298 five-second windows) forecasts request load 5 seconds ahead ($\hat{R}_{t+5s}$) in **0.046 ms**.
- **Zero-Latency Background Polling (`gateway/`):** The Node.js API Gateway polls `POST /predict` asynchronously every 5 seconds — live HTTP requests never wait on ML inference.
- **Pre-Spike Weight Shifting:** As predicted traffic crosses `150 → 230 RPS`, the gateway smoothly shifts routing weights from calm `[0.33, 0.33, 0.34]` to surge **`[0.05, 0.25, 0.70]`**, offloading weak `worker-1` (`0.25 CPU`) and steering 70% of surge volume to `worker-3` (`1.0 CPU`) using **Weighted Least-Connections**:
  $$\text{choose } \arg\min_i \frac{\text{inflight}_i + 1}{w_i}$$

### Layer 2 — Effectively-Once Idempotent Ledger & Auto-Reconciler

```mermaid
flowchart TD
    A(["1. Request Arrives with Unique Idempotency-Key<br/>(e.g., Request #104)"]) --> B{"2. Redis Lock Check<br/>(SET NX EX 10)<br/>Already started?"}
    B -- "Yes (Client Retried)" --> DUP["Duplicate Blocked!<br/>Returns cached response / status<br/>(0 Duplicate Bookings)"]
    B -- "No (First Time)" --> PG["3. Save in PostgreSQL Ledger<br/>PRIMARY KEY (UNIQUE)<br/>Status: PENDING"]
    PG --> W(["4. Worker Processes Booking"])
    W -- "Completed Normally" --> OK(["Atomic SQL CTE Commit<br/>Status: COMMITTED<br/>Response Cached in Redis"])
    W -- "Worker Crashes Mid-Flight" --> CRASH["Row Stays Safely in<br/>PostgreSQL as PENDING"]
    CRASH --> REC["5. Background Auto-Reconciler<br/>FOR UPDATE SKIP LOCKED<br/>Completes work → COMMITTED<br/>(or DLQ after 3 failures)"]
```

- **Redis Fast-Path (`SET NX EX 10` + Response Cache):** Rejects concurrent retries and replays completed responses in sub-millisecond time without hitting PostgreSQL.
- **Single-Statement Atomic SQL CTE (`worker/index.js`):** Transitions `ledger_transactions` from `PENDING → COMMITTED` and inserts into `bookings` (guarded by a partial `UNIQUE` index) in **1 PostgreSQL roundtrip** instead of 4 (`BEGIN / UPDATE / INSERT / COMMIT`), eliminating DB connection-pool contention during 350 RPS bursts.
- **Asynchronous Reconciliation Worker (`worker/reconciler.js`):** Sweeps stale `PENDING` rows (`> 4s` old) every 3 seconds using `FOR UPDATE SKIP LOCKED` and heals them safely to `COMMITTED` (or routes poisoned tasks to `dead_letter_queue` after 3 failed retries).

---

## 3. Verified NASA-HTTP Benchmark Results

Evaluated on a containerized **8-service Docker Compose stack** replaying a real high-burst slice of the **NASA-HTTP trace** (`1995-07-13 09:48:10 → 09:50:10`, amplified to **350 RPS** 5-second peaks, **23,240 logical requests**) with **10% deterministic mid-flight worker crashes** and automatic client retries (up to 2 retries per request with the same `Idempotency-Key`):

| System Configuration | Routing | Idempotency | Reconciler | Median (`p50`) | `p95` Latency | `p99` Latency | Peak `p99` | Goodput | Duplicate % | Orphaned % | Crashes Reconciled |
|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **Baseline 1: Round-Robin** | Static RR | None | No | 34.0 s | 233.1 s | 251.2 s | 254.4 s | 193.5 rps | 10.11% | 10.11% | 0% |
| **Baseline 2: Least-Connections** | Reactive LC | Redis lock only | No | 15.0 ms | 13.2 s | 22.6 s | 23.8 s | 174.8 rps | 0.46% | 10.17% | 0% |
| **Baseline 3: Barua & Kaiser (2024)** | XGBoost Predictive | None | No | 16.8 ms | 55.8 s | 68.1 s | 66.8 s | 193.5 rps | 10.17% | 10.17% | 0% |
| **Proposed System** | **XGBoost Predictive** | **Redis + PG Ledger** | **Yes** | **13.1 ms** | **1.69 s** | **4.49 s** | **5.00 s** | **193.7 rps** | **0.00%** | **0.00%** | **100% (2,363 / 2,363)** |

### Key Takeaways
- **98.2% lower `p99` latency** than Round-Robin (`4.49 s` vs. `251.2 s`) and **93.4% lower** than Barua & Kaiser Base (`68.1 s`).
- **0.00% duplicate bookings & 0.00% orphaned records** under 10% mid-flight crashes, with **100% crash recovery (`2,363 / 2,363` healed, `0` DLQ)**.
- **Zero durability throughput penalty:** In the chaos-off sweep at **300 RPS**, Proposed System `p99` is **34 ms** vs. Base **35 ms** (and Round-Robin **13,348 ms**), sustaining **496.0 RPS** at 500 RPS offered load.
- **Forecast accuracy:** XGBoost achieves **RMSE 2.62 / MAE 1.94** across 95,260 test windows vs. 30-second Moving Average **RMSE 2.74 / MAE 2.00** (**4.5%** RMSE improvement, **0.046 ms** single-row inference).

### Benchmark Figures

| Fig. 1 — Short-Horizon Forecast Accuracy | Fig. 2 — Tail Latency (`p95` / `p99`) |
|---|---|
| ![Forecast Accuracy](benchmark/results/fig1_forecast_accuracy.png) | ![Tail Latency](benchmark/results/fig2_tail_latency.png) |

| Fig. 3 — Sustained Throughput (Zero Overhead) | Fig. 4 — Consistency & Crash Recovery (10% Crashes) |
|---|---|
| ![Throughput Comparison](benchmark/results/fig3_throughput_comparison.png) | ![Consistency Recovery](benchmark/results/fig4_consistency_recovery.png) |

---

## 4. Interactive Architecture Visualizers

To make the routing math and crash-recovery state machine immediately intuitive during presentations without needing Docker running, this repo includes two interactive client-side visualizers:

1. **Step-by-Step React Interactive Visualizer (`visualizer/`):**
   - Built with **React + Vite + Tailwind CSS + Framer Motion + Lucide Icons**.
   - Features a **Speed Toggle** (`Slow 0.5x | Normal 1x | Fast 2x`), **Pause/Play**, live Gateway **Decision Breakdown** (`Active Requests ÷ Server Weight`), separate animated **Redis Lock**, **PostgreSQL Ledger**, and **Auto-Reconciler** nodes, dynamic server scaling (`2–5` servers), separate **`Send Duplicate Request`** & **`Crash a Server`** buttons, and a **4-Model Live Comparison Table**.
   - Deploy directly to Vercel/Netlify by setting the Root Directory to `visualizer/`.
2. **Standalone Zero-Build Visualizer (`index.html`):**
   - Single-file HTML/CSS/JS dashboard that opens directly in any browser or deploys to GitHub Pages with zero build step.

---

## 5. Repository Structure

```text
.
├── predictor/            # Phase 1: NASA-HTTP parser, XGBoost training, FastAPI /predict service
│   ├── features.py       # Shared 12-feature sliding-window extractor (training & serving)
│   ├── prepare_data.py   # Parses 1.89M NASA-HTTP logs into 1s & 5s time-series
│   ├── train_model.py    # Chronological 80/20 training & RMSE/MAE evaluation
│   ├── app.py            # FastAPI /predict endpoint (<1 ms inference)
│   └── models/           # Pre-trained xgb_load_model.json & model_meta.json
├── gateway/              # Phase 2: Node.js reverse proxy (round_robin | least_conn | predictive)
├── worker/               # Phase 3: Booking worker (none | cache | ledger), chaos injection, reconciler.js
├── db/init.sql           # PostgreSQL schema: ledger_transactions, bookings, dead_letter_queue
├── benchmark/            # Phase 4: Async NASA-HTTP replay harness, Matplotlib charts & saved results
├── visualizer/           # Interactive React + Tailwind + Framer Motion step-by-step architecture simulator
├── docs/                 # High-resolution architecture & flow diagrams (PDF)
├── scripts/run_all.sh    # One-command full pipeline (Python env → data → train → Docker → benchmark)
├── index.html            # Standalone zero-build interactive visualizer
└── docker-compose.yml    # Full 8-container stack (Postgres, Redis, Predictor, Gateway, 3 Workers, Reconciler)
```

---

## 6. Quick Start

### A. Run the Full Microservices Stack (Docker Compose)
```bash
docker compose up -d --build

# Verify health & loaded XGBoost model
curl http://localhost:8080/health
curl http://localhost:8000/health
```

**Test idempotency live (send the same `Idempotency-Key` twice):**
```bash
# 1st request -> 201 Created
curl -i -X POST http://localhost:8080/api/reserve \
  -H 'Idempotency-Key: demo-101' -H 'content-type: application/json' \
  -d '{"item":"flight-DEL-BOM","amount":4500}'

# 2nd request (retry) -> 200 OK ("replayed": true, 0 duplicates!)
curl -i -X POST http://localhost:8080/api/reserve \
  -H 'Idempotency-Key: demo-101' -H 'content-type: application/json' \
  -d '{"item":"flight-DEL-BOM","amount":4500}'

# Audit database consistency & router weights
curl http://localhost:8080/admin/stats?expected=1
curl http://localhost:8080/admin/router
```

### B. Re-Run the NASA-HTTP Benchmark & Charts
```bash
bash scripts/run_all.sh --quick   # 2-min replay x 4 configs + throughput sweep (~15 min)
bash scripts/run_all.sh           # Full 10-min replay x 4 configs (~50 min)
```

### C. Run the Interactive React Visualizer
```bash
cd visualizer
npm install
npm run dev       # Local dev server
npm run build     # Production build -> visualizer/dist/
```

---

## 7. Tech Stack

- **Machine Learning & Analytics:** Python 3.11, XGBoost, Pandas, NumPy, FastAPI, Matplotlib
- **Microservices & Routing:** Node.js 20, Express, Undici (HTTP/1.1 connection pooling), ioredis, node-postgres (`pg`)
- **State & Durability:** Redis 7 (atomic `SET NX` locks & response cache), PostgreSQL 16 (ACID ledger, single-statement CTE commits, `FOR UPDATE SKIP LOCKED`, Dead-Letter Queue)
- **Containerization & Load Testing:** Docker Compose (ARM64 Alpine images with CPU resource caps), Python `asyncio` + `httpx`
- **Interactive Simulation UI:** React 18, Vite, Tailwind CSS, Framer Motion, Lucide React

---

## 8. References

1. **Barua, R., & Kaiser, M. S. (2024).** *Microservices-Based Framework for Predictive Analytics and Real-time Performance Enhancement.* arXiv:2412.15616.
2. **Phan, L. A., et al. (2022).** *Graph-PHPA: Graph-based Proactive Horizontal Pod Autoscaling for Microservices.* IEEE CloudNet / arXiv:2209.02551.
3. **Singh, R., et al. (2022).** *Integrating Idempotency and Reconciliation in Distributed Payment and Event Pipelines.* IEEE Transactions on Services Computing, 15(3).
4. **KSC-NASA HTTP Server Access Logs (July 1995).** Internet Traffic Archive (`ita.ee.lbl.gov`).

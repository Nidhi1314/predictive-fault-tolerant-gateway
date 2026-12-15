"""
Generates the 4 report figures + summary metrics table from benchmark/results/.

  fig1_forecast_accuracy.png      actual vs XGBoost vs moving-average load (test split)
  fig2_tail_latency.png           p95 / p99 latency during burst peaks, 4 systems
  fig3_throughput_comparison.png  goodput vs offered load (sweep, chaos off)
  fig4_consistency_recovery.png   duplicate & orphaned rates under 10% crashes
  summary_metrics.csv / .md

Usage: python make_charts.py [results_dir]
"""
import json
import os
import sys

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
import numpy as np  # noqa: E402
import pandas as pd  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
MODELS = os.path.join(HERE, "..", "predictor", "models")
ORDER = ["rr", "lc", "base", "proposed"]
COLORS = {"rr": "#9e9e9e", "lc": "#64b5f6", "base": "#ffb74d", "proposed": "#2e7d32"}
LABELS = {
    "rr": "Round-Robin",
    "lc": "Least-Connections",
    "base": "Barua & Kaiser (2024)\nBase (XGB routing)",
    "proposed": "Proposed\n(XGB + Ledger + Reconciler)",
}

plt.rcParams.update({"figure.dpi": 110, "savefig.dpi": 300, "font.size": 10, "axes.grid": True, "grid.alpha": 0.3})


def fig1(out):
    path = os.path.join(MODELS, "forecast_test_predictions.csv")
    if not os.path.exists(path):
        print("[charts] skip fig1 (no forecast_test_predictions.csv - run predictor/train_model.py)")
        return
    df = pd.read_csv(path, parse_dates=["ts"], index_col="ts")
    with open(os.path.join(MODELS, "model_meta.json")) as fh:
        m = json.load(fh)["metrics"]
    # show the busiest/most volatile 1-hour stretch of the test period
    win = 720
    score = df["actual"].rolling(win).std() * df["actual"].rolling(win).mean()
    end = score.idxmax()
    seg = df.loc[end - pd.Timedelta(hours=1) : end]

    fig, ax = plt.subplots(figsize=(12, 4.8))
    ax.plot(seg.index, seg["actual"], color="#424242", lw=1.0, label="Actual (NASA-HTTP)")
    ax.plot(seg.index, seg["xgboost"], color="#d32f2f", lw=1.4, label="XGBoost forecast (t+5 s)")
    ax.plot(seg.index, seg["moving_average"], color="#1976d2", lw=1.2, ls="--", label="Moving average (30 s)")
    ax.set_title("Fig. 1 - Short-horizon load forecast: actual vs predicted requests per 5-s window")
    ax.set_xlabel("Time (July 1995, KSC local)")
    ax.set_ylabel("Requests / 5 s window")
    txt = (
        f"Full test split ({len(df):,} windows)\n"
        f"XGBoost:  RMSE {m['xgboost']['rmse']:.2f}   MAE {m['xgboost']['mae']:.2f}\n"
        f"Mov. Avg: RMSE {m['moving_average_30s']['rmse']:.2f}   MAE {m['moving_average_30s']['mae']:.2f}\n"
        f"RMSE improvement: {m['xgboost'].get('rmse_improvement_vs_sma_pct', 0):.1f}%"
    )
    ax.text(0.01, 0.97, txt, transform=ax.transAxes, va="top", family="monospace", fontsize=9,
            bbox=dict(boxstyle="round", fc="white", ec="#bdbdbd", alpha=0.95))
    ax.legend(loc="upper right")
    fig.autofmt_xdate()
    fig.tight_layout()
    fig.savefig(os.path.join(out, "fig1_forecast_accuracy.png"))
    plt.close(fig)
    print("[charts] fig1_forecast_accuracy.png")


def _present(summary):
    return [k for k in ORDER if k in summary.get("configs", {})]


def bar_labels(ax, bars, fmt="{:.0f}"):
    for b in bars:
        h = b.get_height()
        if np.isfinite(h):
            ax.annotate(fmt.format(h), (b.get_x() + b.get_width() / 2, h), ha="center", va="bottom",
                        fontsize=8, xytext=(0, 2), textcoords="offset points")


def fig2(out, summary):
    keys = _present(summary)
    if not keys:
        return
    c = summary["configs"]
    x = np.arange(len(keys))
    w = 0.2
    fig, ax = plt.subplots(figsize=(10, 5))
    series = [
        ("p95 (all)", "p95_ms", 0.45, None),
        ("p99 (all)", "p99_ms", 0.65, None),
        ("p95 (burst peaks)", "peak_p95_ms", 0.85, "//"),
        ("p99 (burst peaks)", "peak_p99_ms", 1.0, "//"),
    ]
    for j, (lab, field, alpha, hatch) in enumerate(series):
        vals = [c[k]["client"][field] for k in keys]
        bars = ax.bar(x + (j - 1.5) * w, vals, w, label=lab, color=[COLORS[k] for k in keys], alpha=alpha,
                      hatch=hatch, edgecolor="black", linewidth=0.5)
        bar_labels(ax, bars)
    ax.set_xticks(x)
    ax.set_xticklabels([LABELS[k] for k in keys])
    ax.set_ylabel("End-to-end latency incl. retries (ms)")
    ax.set_title("Fig. 2 - Tail latency (p95 / p99) on NASA-HTTP burst replay, 10% crash injection")
    ax.legend(ncol=2, fontsize=8)
    fig.tight_layout()
    fig.savefig(os.path.join(out, "fig2_tail_latency.png"))
    plt.close(fig)
    print("[charts] fig2_tail_latency.png")


def fig3(out, summary):
    path = os.path.join(out, "throughput_sweep.csv")
    fig, ax = plt.subplots(figsize=(9, 5))
    if os.path.exists(path):
        d = pd.read_csv(path)
        mx = d["offered_rps"].max()
        ax.plot([0, mx], [0, mx], ls=":", color="black", lw=1, label="Ideal (goodput = offered)")
        for k in ORDER:
            s = d[d["config"] == k].sort_values("offered_rps")
            if len(s):
                ax.plot(s["offered_rps"], s["goodput_rps"], marker="o", lw=2, color=COLORS[k],
                        label=LABELS[k].replace("\n", " "))
        ax.set_xlabel("Offered load (requests / s)")
        ax.set_ylabel("Successful requests / s")
        ax.set_title("Fig. 3 - Sustained throughput vs offered load (chaos off: pure idempotency overhead)")
        ax.legend(fontsize=8)
    else:
        keys = _present(summary)
        vals = [summary["configs"][k]["client"]["goodput_rps"] for k in keys]
        bars = ax.bar([LABELS[k] for k in keys], vals, color=[COLORS[k] for k in keys], edgecolor="black")
        bar_labels(ax, bars)
        ax.set_ylabel("Successful requests / s")
        ax.set_title("Fig. 3 - Sustained throughput on NASA-HTTP replay")
    fig.tight_layout()
    fig.savefig(os.path.join(out, "fig3_throughput_comparison.png"))
    plt.close(fig)
    print("[charts] fig3_throughput_comparison.png")


def fig4(out, summary):
    keys = _present(summary)
    if not keys:
        return
    c = summary["configs"]
    dup = np.array([c[k]["consistency"]["duplicate_pct"] for k in keys])
    orph = np.array([c[k]["consistency"]["orphaned_pct"] for k in keys])
    fig, ax = plt.subplots(figsize=(10, 5.2))
    x = np.arange(len(keys))
    b1 = ax.bar(x, dup, 0.55, label="Duplicate writes (key booked >1x)", color="#e53935", edgecolor="black")
    b2 = ax.bar(x, orph, 0.55, bottom=dup, label="Orphaned PENDING (half-finished, never completed)",
                color="#fb8c00", edgecolor="black")
    top = max(1.0, float((dup + orph).max()))
    for i, k in enumerate(keys):
        cs = c[k]["consistency"]
        lines = [f"dup {dup[i]:.2f}%", f"orph {orph[i]:.2f}%"]
        if k == "proposed" or cs.get("ledger_rows", 0) > 0:
            rec = cs.get("reconciled_pct_of_crashes")
            lines.append(f"reconciled {rec:.1f}%" if rec is not None else "reconciled n/a")
            lines.append(f"DLQ {cs.get('dead_letter', 0)}")
        ax.text(i, dup[i] + orph[i] + top * 0.02, "\n".join(lines), ha="center", va="bottom", fontsize=8)
    ax.set_ylim(0, top * 1.35)
    ax.set_xticks(x)
    ax.set_xticklabels([LABELS[k] for k in keys])
    ax.set_ylabel("% of logical requests affected")
    crashes = [c[k]["consistency"].get("chaos_crashes", 0) for k in keys]
    ax.set_title(f"Fig. 4 - Consistency under 10% mid-flight crashes (crashes per run: {crashes})")
    ax.legend(loc="upper right", fontsize=8)
    fig.tight_layout()
    fig.savefig(os.path.join(out, "fig4_consistency_recovery.png"))
    plt.close(fig)
    print("[charts] fig4_consistency_recovery.png")


def table(out, summary):
    keys = _present(summary)
    if not keys:
        return
    rows = []
    for k in keys:
        cfg, cl, cs = summary["configs"][k]["config"], summary["configs"][k]["client"], summary["configs"][k]["consistency"]
        rec = cs.get("reconciled_pct_of_crashes")
        rows.append({
            "System": cfg["label"],
            "Routing": cfg["routing_mode"],
            "Idempotency": cfg["idempotency"],
            "Reconciler": "yes" if cfg["reconciler"] else "no",
            "Requests": cl["requests"],
            "Success %": round(cl["success_pct"], 2),
            "Retried %": round(cl["retry_pct"], 2),
            "p50 ms": round(cl["p50_ms"], 1),
            "p95 ms": round(cl["p95_ms"], 1),
            "p99 ms": round(cl["p99_ms"], 1),
            "Peak p95 ms": round(cl["peak_p95_ms"], 1),
            "Peak p99 ms": round(cl["peak_p99_ms"], 1),
            "Goodput rps": round(cl["goodput_rps"], 1),
            "Crashes": cs["chaos_crashes"],
            "Duplicate %": round(cs["duplicate_pct"], 3),
            "Orphaned %": round(cs["orphaned_pct"], 3),
            "Committed %": round(cs["committed_pct"], 2),
            "Reconciled % of crashes": round(rec, 1) if rec is not None else "-",
            "DLQ": cs["dead_letter"],
        })
    df = pd.DataFrame(rows)
    df.to_csv(os.path.join(out, "summary_metrics.csv"), index=False)
    w = summary.get("workload", {})
    md = [
        "# Benchmark summary",
        "",
        f"Workload: NASA-HTTP slice {w.get('nasa_slice_start')} -> {w.get('nasa_slice_end')}, "
        f"amplification K={w.get('amplification_K', 0):.1f}, {w.get('logical_requests', 0):,} logical requests, "
        f"mean {w.get('mean_rps', 0):.0f} RPS, 5-s peak {w.get('peak_5s_rps', 0):.0f} RPS.",
        "",
        "| " + " | ".join(df.columns) + " |",
        "|" + "|".join(["---"] * len(df.columns)) + "|",
    ]
    for _, r in df.iterrows():
        md.append("| " + " | ".join(str(v) for v in r.values) + " |")
    with open(os.path.join(out, "summary_metrics.md"), "w") as fh:
        fh.write("\n".join(md) + "\n")
    print("[charts] summary_metrics.csv / summary_metrics.md")


def main(out=None):
    out = out or os.path.join(HERE, "results")
    os.makedirs(out, exist_ok=True)
    summary = {}
    sp = os.path.join(out, "run_summary.json")
    if os.path.exists(sp):
        with open(sp) as fh:
            summary = json.load(fh)
    fig1(out)
    if summary:
        fig2(out, summary)
        fig3(out, summary)
        fig4(out, summary)
        table(out, summary)
    else:
        print("[charts] no run_summary.json yet - only fig1 generated")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else None)

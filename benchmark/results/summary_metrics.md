# Benchmark summary

Workload: NASA-HTTP slice 1995-07-13 09:48:10 -> 1995-07-13 09:50:10, amplification K=35.0, 23,240 logical requests, mean 194 RPS, 5-s peak 350 RPS.

| System | Routing | Idempotency | Reconciler | Requests | Success % | Retried % | p50 ms | p95 ms | p99 ms | Peak p95 ms | Peak p99 ms | Goodput rps | Crashes | Duplicate % | Orphaned % | Committed % | Reconciled % of crashes | DLQ |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Round-Robin | round_robin | none | no | 23240 | 99.9 | 11.61 | 34016.3 | 233078.9 | 251215.7 | 240018.7 | 254370.4 | 193.5 | 2578 | 10.108 | 10.112 | 99.9 | 0 | 0 |
| Least-Connections | least_conn | cache | no | 23240 | 90.25 | 10.17 | 15.0 | 13198.9 | 22586.4 | 11776.8 | 23817.5 | 174.8 | 2371 | 0.456 | 10.168 | 90.25 | 0 | 0 |
| Barua & Kaiser (2024) Base | predictive | none | no | 23240 | 99.91 | 10.17 | 16.8 | 55777.2 | 68145.8 | 58120.6 | 66796.4 | 193.5 | 2595 | 10.168 | 10.168 | 99.91 | 0 | 0 |
| Proposed System | predictive | ledger | yes | 23240 | 100.0 | 10.17 | 13.1 | 1687.4 | 4486.8 | 1865.9 | 4997.3 | 193.7 | 2363 | 0.0 | 0.0 | 100.0 | 100 | 0 |

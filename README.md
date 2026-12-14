RECEIPT: <DGP1.eyJ2IjoxLCJyIjoiMjMzMDg0IiwibiI6IlBBUlRIIFNBQ0hJTiBURVJFREVTQUkiLCJzIjoxNzk3MjI3NDczMTE1LCJhIjp7fSwidCI6e30sImNyIjozODUyNDg5LCJnIjo1OTI3MzgzfQ.emvjlu>

# NOC-4491 · Night Shift Handover Console

Streaming multi-worker telecom KPI ingestion pipeline (**Node.js + `worker_threads` + Express**) and operations console (**React + Vite**).

## What Was Wrong in the Data Dictionary

- **`prb_util` for Vendor `CHARLIE`**: The data dictionary describes `prb_util` as a `0–100` percentage across all cells, whereas in `kpi_5min.csv`, Vendor `CHARLIE` cells report `prb_util` as a `0.0–1.0` ratio (`min = 0`, `max = 0.995`, `mean = 0.4200`) while `ALPHA` (`mean = 42.08`, `max = 99.5`) and `BRAVO` (`mean = 42.25`, `max = 99.5`) report `0–100`%.
  - **Fix applied**: The pipeline normalizes `CHARLIE` `prb_util` values by `* 100` before applying R7 (`42.10%` overall mean PRB vs `32.97%` unnormalized).
- **Maintenance window vs KPI timestamps**: `kpi_5min.csv` and `cells.csv` timestamps are UTC (`Z`), whereas `maintenance_windows.csv` uses `start_ist` / `end_ist` (IST, `UTC+05:30`). Windows are converted to UTC before matching R6.

## Pipeline Architecture & Throughput Benchmark

- **Streaming**: `server/pipeline/streamPipeline.js` streams `data/kpi_5min.csv` chunk-by-chunk (`fs.createReadStream`) without loading the file into memory.
- **Multi-worker sharding**: Rows are partitioned by `site_id` across `N` Node.js `worker_threads` (`server/pipeline/kpiWorker.js`) with bounded batch backpressure.
- **Bounded 2-hour reorder window (R1/R2)**: Each worker maintains a per-cell sliding window behind `watermark - 2h` (`24 × 5-min` slots), deduplicating by highest `ingest_seq` (R1) before flushing finalized slots in time order to compute R3 counter deltas/resets, R4/R5 outage runs, and R7 PRB averages.

Measured on `data/kpi_5min.csv` (278,076 data rows):

- **1 worker**: `115,634 rows/sec` (`2,404.8 ms`)
- **4 workers**: `214,165 rows/sec` (`1,298.4 ms`, `1.85x` speedup, deterministic match)

## Computed Answers (Before Change Request)

- **A1 (Clean readings after R1)**: `272624`
- **A2 (Total traffic, GB by R3)**: `67279.38`
- **A3 (Unplanned site incidents by R4–R6)**: `16` (23 total merged site incidents: 7 planned, 16 unplanned)
- **A4 (Mean PRB, % by R7)**: `42.10`
- **A5 (Sleeping cells)**: `MH1117-2,MH1685-1,MH2744-1,MH3582-2,MH6088-3,MH7871-2`

## Change Request Handling (`kpi_late.csv` + `>= 3` Down Intervals)

- **Incremental patch (no full feed re-read)**: `applyChangeRequest()` in `server/pipeline/streamPipeline.js` retains per-cell compact typed arrays (`slotIngestSeq`, `slotDl`, `slotStatus`, `slotPrb`, etc.), streams **only `data/kpi_late.csv`** (`98` rows: `69` gap-filled, `29` replaced via R1), recalculates R3 traffic deltas only for affected cells, and re-evaluates site incidents with `minDownIntervals = 3`.
- **A6 (Total traffic after change, GB)**: `67282.61`
- **A7 (Unplanned incidents after change)**: `14` (`21` total site incidents: `7` planned, `14` unplanned — `kpi_late.csv` adds 1 unplanned incident on `MH4672`, while the `>= 3` rule drops 3 two-interval unplanned incidents on `MH7386`, `MH2582`, and `MH2151`)

## How to Run

Prerequisites: **Node.js 18+** (tested on `v22.17.0`).

```bash
# 1. Install backend and frontend dependencies
npm run setup

# 2. Build the React console
npm run build

# 3. Start the Express API + React console on http://localhost:3000
npm start
```

Additional commands:

```bash
# Run the streaming pipeline CLI (4 workers) and print JSON metrics
npm run pipeline

# Benchmark 1 worker vs 4 workers throughput
npm run benchmark

# Run automated API & UI contract verification (including handover_ref: NOC-4491)
npm test
```

## API Contract

All `/api/*` JSON responses include `"handover_ref": "NOC-4491"` at the top level:

- `GET /api/health`
- `GET /api/summary`
- `GET /api/incidents`
- `GET /api/sleeping-cells`
- `GET /api/heatmap`
- `GET /api/cells/:cellId`
- `POST /api/change-request/apply`
- `POST /api/pipeline/benchmark`

## What Was Cut / Trade-offs

- Kept per-cell telemetry in compact typed arrays (`Uint8Array` / `Float64Array` / `Float32Array`) in memory after streaming rather than standing up PostgreSQL/TimescaleDB, prioritizing fast zero-config startup from `README.md`.
- No authentication/login screen per brief.

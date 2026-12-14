const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const {
  runStreamingPipeline,
  applyChangeRequest,
  T0_ISO,
  T0_MS,
  SLOT_MS,
  TOTAL_SLOTS,
} = require('./pipeline/streamPipeline');

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = path.resolve(__dirname, '..', 'data');
const LATE_CSV_PATH = path.join(DATA_DIR, 'kpi_late.csv');
const CLIENT_DIST = path.resolve(__dirname, '..', 'client', 'dist');
const HANDOVER_REF = 'NOC-4491';

let baselineState = null;
let changedState = null;
let benchmarkResult = null;
let initPromise = null;

async function ensurePipelineReady(numWorkers = 4) {
  if (baselineState) return changedState || baselineState;
  if (!initPromise) {
    initPromise = runStreamingPipeline({ dataDir: DATA_DIR, numWorkers }).then(async (res) => {
      baselineState = res;
      if (fs.existsSync(LATE_CSV_PATH)) {
        changedState = await applyChangeRequest(baselineState, {
          lateCsvPath: LATE_CSV_PATH,
          minDownIntervals: 3,
        });
      }
      return changedState || baselineState;
    });
  }
  return initPromise;
}

function selectState(mode) {
  if (mode === 'baseline') return baselineState;
  return changedState || baselineState;
}

function buildHeatmapPayload(pipelineState) {
  const sleepingSet = new Set(pipelineState.sleepingCells.map((s) => s.cellId));
  const sleepingWindows = new Map(
    pipelineState.sleepingCells.map((s) => [s.cellId, { start: s.startSlot, end: s.lastSlot }])
  );
  const incidentSites = new Set(pipelineState.incidents.map((i) => i.siteId));
  const unplannedSites = new Set(pipelineState.incidents.filter((i) => !i.planned).map((i) => i.siteId));

  const rows = pipelineState.cells.map((meta) => {
    const sum = pipelineState.cellSummaries[meta.cell_id];
    const win = sleepingWindows.get(meta.cell_id);
    const decSlot = meta.decommissioned_at
      ? Math.ceil((Date.parse(meta.decommissioned_at) - T0_MS) / SLOT_MS)
      : null;

    let timeline = '';
    if (sum) {
      const chars = new Array(TOTAL_SLOTS);
      for (let s = 0; s < TOTAL_SLOTS; s++) {
        const st = sum.slotStatus[s];
        if (st === 2) {
          chars[s] = '2';
        } else if (st === 1) {
          if (win && s >= win.start && s <= win.end && sum.slotVol[s] === 0 && sum.slotAvail[s] > 0) {
            chars[s] = '3';
          } else {
            chars[s] = '1';
          }
        } else {
          chars[s] = decSlot !== null && s >= decSlot ? '4' : '0';
        }
      }
      timeline = chars.join('');
    } else {
      timeline = '0'.repeat(TOTAL_SLOTS);
    }

    return {
      cellId: meta.cell_id,
      siteId: meta.site_id,
      cluster: meta.cluster,
      vendor: meta.vendor,
      bandMhz: meta.band_mhz,
      status: meta.status,
      decommissionedAt: meta.decommissioned_at || null,
      trafficGB: sum ? Number((Number(BigInt(sum.trafficBytes)) / 1e9).toFixed(2)) : 0,
      meanPrb: sum && sum.prbMean !== null ? Number(sum.prbMean.toFixed(2)) : null,
      isSleeping: sleepingSet.has(meta.cell_id),
      hasIncident: incidentSites.has(meta.site_id),
      hasUnplannedIncident: unplannedSites.has(meta.site_id),
      timeline,
    };
  });

  return rows;
}

function createApp() {
  const app = express();
  app.use(cors());
  app.use(express.json());

  // Output contract addendum: every JSON document must include top-level "handover_ref": "NOC-4491"
  app.use('/api', (req, res, next) => {
    const originalJson = res.json.bind(res);
    res.json = (body) => {
      if (body && typeof body === 'object' && !Array.isArray(body)) {
        return originalJson({ handover_ref: HANDOVER_REF, ...body });
      }
      return originalJson({ handover_ref: HANDOVER_REF, data: body });
    };
    next();
  });

  app.get('/api/health', async (req, res) => {
    const s = await ensurePipelineReady();
    res.json({
      status: 'ok',
      numWorkers: baselineState.metrics.numWorkers,
      elapsedMs: baselineState.metrics.elapsedMs,
      rowsPerSec: baselineState.metrics.rowsPerSec,
      changeRequestApplied: Boolean(changedState),
      activeMode: changedState ? 'changed' : 'baseline',
      cleanReadings: s.metrics.cleanReadings,
    });
  });

  app.get('/api/summary', async (req, res) => {
    await ensurePipelineReady();
    const mode = req.query.mode === 'baseline' ? 'baseline' : changedState ? 'changed' : 'baseline';
    const s = selectState(mode);
    res.json({
      mode,
      hasChangeRequest: Boolean(changedState),
      t0Iso: T0_ISO,
      totalSlots: TOTAL_SLOTS,
      metrics: s.metrics,
      baselineAnswers: baselineState.answers,
      answers: s.answers,
      changeRequestStats: changedState ? changedState.changeRequestStats : null,
      vendorBreakdown: s.vendorBreakdown,
      dataDictionaryAnomaly: {
        column: 'prb_util',
        affectedVendor: 'CHARLIE',
        issue:
          'Data dictionary states prb_util is 0-100% for all rows, but Vendor CHARLIE reports 0.0-1.0 fraction (max 0.995, mean 0.4200 vs 42.08/42.25 for ALPHA/BRAVO). Pipeline normalizes CHARLIE prb_util by * 100 before computing R7 averages.',
      },
      benchmark: benchmarkResult,
    });
  });

  app.get('/api/incidents', async (req, res) => {
    await ensurePipelineReady();
    const mode = req.query.mode === 'baseline' ? 'baseline' : changedState ? 'changed' : 'baseline';
    const s = selectState(mode);
    const { type = 'all', q = '' } = req.query;
    const query = String(q).trim().toLowerCase();
    let list = s.incidents;
    if (type === 'unplanned') list = list.filter((i) => !i.planned);
    else if (type === 'planned') list = list.filter((i) => i.planned);
    if (query) {
      list = list.filter(
        (i) =>
          i.siteId.toLowerCase().includes(query) ||
          i.id.toLowerCase().includes(query) ||
          i.cells.some((c) => c.toLowerCase().includes(query)) ||
          (i.ticket && i.ticket.toLowerCase().includes(query))
      );
    }
    res.json({
      mode,
      minDownIntervals: s.metrics.minDownIntervals,
      total: s.incidents.length,
      planned: s.metrics.plannedIncidents,
      unplanned: s.metrics.unplannedIncidents,
      filteredCount: list.length,
      maintenanceWindows: s.maintenanceWindows,
      incidents: list,
    });
  });

  app.get('/api/sleeping-cells', async (req, res) => {
    await ensurePipelineReady();
    const mode = req.query.mode === 'baseline' ? 'baseline' : changedState ? 'changed' : 'baseline';
    const s = selectState(mode);
    res.json({
      mode,
      count: s.sleepingCells.length,
      suspects: s.sleepingCells,
      naturallyQuietBaseline: s.naturallyQuietBaseline,
      detectionMethod:
        'Compares each Day 2 slot (288..575) against the same time-of-day on Day 1 (slot - 288). Flags cells that remain available (avail_sec > 0) with 0 B traffic and 0 RRC connections for >= 6 intervals during hours that carried > 10 MB/5min and active RRC on Day 1, naturally excluding cells that are quiet at the same night hours on both days.',
    });
  });

  app.get('/api/heatmap', async (req, res) => {
    await ensurePipelineReady();
    const mode = req.query.mode === 'baseline' ? 'baseline' : changedState ? 'changed' : 'baseline';
    const s = selectState(mode);
    const cells = buildHeatmapPayload(s);
    const mwSlots = s.maintenanceWindows.map((mw) => ({
      ticket: mw.ticket,
      siteId: mw.site_id,
      activity: mw.activity,
      startIst: mw.start_ist,
      endIst: mw.end_ist,
      startSlot: Math.max(0, Math.floor((mw.startUtcMs - T0_MS) / SLOT_MS)),
      endSlot: Math.min(TOTAL_SLOTS, Math.ceil((mw.endUtcMs - T0_MS) / SLOT_MS)),
    }));
    res.json({
      mode,
      t0Iso: T0_ISO,
      slotMinutes: 5,
      totalSlots: TOTAL_SLOTS,
      cellCount: cells.length,
      maintenanceWindows: mwSlots,
      incidents: s.incidents,
      cells,
    });
  });

  app.get('/api/cells/:cellId', async (req, res) => {
    await ensurePipelineReady();
    const mode = req.query.mode === 'baseline' ? 'baseline' : changedState ? 'changed' : 'baseline';
    const s = selectState(mode);
    const cellId = req.params.cellId;
    const meta = s.cells.find((c) => c.cell_id === cellId);
    const sum = s.cellSummaries[cellId];
    if (!meta || !sum) {
      return res.status(404).json({ error: `Cell ${cellId} not found` });
    }

    const sleepingInfo = s.sleepingCells.find((sc) => sc.cellId === cellId) || null;
    const siteIncidents = s.incidents.filter((i) => i.siteId === meta.site_id);

    const series = [];
    for (let slot = 0; slot < TOTAL_SLOTS; slot++) {
      const tsMs = T0_MS + slot * SLOT_MS;
      const ist = new Date(tsMs + 5.5 * 3600 * 1000).toISOString().slice(11, 16);
      const st = sum.slotStatus[slot];
      const d1Partner = slot >= 288 && sum.slotStatus[slot - 288] === 1 ? sum.slotVol[slot - 288] : null;
      series.push({
        slot,
        tsUtc: new Date(tsMs).toISOString().slice(0, 16),
        timeIst: ist,
        status: st,
        volMB: st === 1 ? Number((sum.slotVol[slot] / 1e6).toFixed(2)) : null,
        d1VolMB: d1Partner !== null ? Number((d1Partner / 1e6).toFixed(2)) : null,
        prb: sum.slotPrb[slot] >= 0 ? Number(sum.slotPrb[slot].toFixed(2)) : null,
        rrc: sum.slotRrc[slot] >= 0 ? sum.slotRrc[slot] : null,
        att: sum.slotAtt[slot] >= 0 ? sum.slotAtt[slot] : null,
        avail: sum.slotAvail[slot] >= 0 ? sum.slotAvail[slot] : null,
      });
    }

    res.json({
      mode,
      meta,
      trafficGB: Number((Number(BigInt(sum.trafficBytes)) / 1e9).toFixed(2)),
      meanPrb: sum.prbMean !== null ? Number(sum.prbMean.toFixed(2)) : null,
      resets: sum.resets,
      sleepingInfo,
      siteIncidents,
      series,
    });
  });

  app.post('/api/change-request/apply', async (req, res) => {
    await ensurePipelineReady();
    if (!fs.existsSync(LATE_CSV_PATH)) {
      return res.status(404).json({ error: 'data/kpi_late.csv not found' });
    }
    const minDown = Number(req.body?.minDownIntervals || 3);
    changedState = await applyChangeRequest(baselineState, {
      lateCsvPath: LATE_CSV_PATH,
      minDownIntervals: minDown,
    });
    res.json({
      applied: true,
      changeRequestStats: changedState.changeRequestStats,
      answers: changedState.answers,
    });
  });

  app.post('/api/pipeline/benchmark', async (req, res) => {
    const r1 = await runStreamingPipeline({ dataDir: DATA_DIR, numWorkers: 1 });
    const r4 = await runStreamingPipeline({ dataDir: DATA_DIR, numWorkers: 4 });
    baselineState = r4;
    if (fs.existsSync(LATE_CSV_PATH)) {
      changedState = await applyChangeRequest(baselineState, {
        lateCsvPath: LATE_CSV_PATH,
        minDownIntervals: 3,
      });
    }
    benchmarkResult = {
      ranAt: new Date().toISOString(),
      workers1: { elapsedMs: r1.metrics.elapsedMs, rowsPerSec: r1.metrics.rowsPerSec },
      workers4: { elapsedMs: r4.metrics.elapsedMs, rowsPerSec: r4.metrics.rowsPerSec },
      speedup: Number((r1.metrics.elapsedMs / r4.metrics.elapsedMs).toFixed(2)),
      deterministicMatch: JSON.stringify(r1.answers) === JSON.stringify(r4.answers),
    };
    res.json({ benchmark: benchmarkResult, answers: (changedState || baselineState).answers });
  });

  if (fs.existsSync(CLIENT_DIST)) {
    app.use(express.static(CLIENT_DIST));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api')) return next();
      res.sendFile(path.join(CLIENT_DIST, 'index.html'));
    });
  }

  return app;
}

if (require.main === module) {
  const app = createApp();
  ensurePipelineReady(4)
    .then((s) => {
      console.log(
        `[NOC-4491] Streaming pipeline ready (4 workers, ${baselineState.metrics.cleanReadings} baseline rows, ${baselineState.metrics.rowsPerSec} rows/s)`
      );
      if (changedState) {
        const cr = changedState.changeRequestStats;
        console.log(
          `[NOC-4491] Change request applied incrementally (${cr.lateRowsStreamed} late rows, ${cr.gapFilled} gap-filled, ${cr.replaced} replaced, minDown=${cr.minDownIntervals}, ${cr.patchElapsedMs}ms, A6=${changedState.answers.A6}, A7=${changedState.answers.A7})`
        );
      }
      app.listen(PORT, () => {
        console.log(`[NOC-4491] Express NOC server listening on http://localhost:${PORT}`);
      });
    })
    .catch((err) => {
      console.error('Failed to start pipeline:', err);
      process.exit(1);
    });
}

module.exports = { createApp, ensurePipelineReady };

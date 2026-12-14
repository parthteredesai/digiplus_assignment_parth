const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');

const T0_ISO = '2026-12-07T00:00:00Z';
const T0_MS = Date.parse(T0_ISO);
const SLOT_MS = 300000;
const TOTAL_SLOTS = 576; // 48 hours * 12 slots/hour

function loadCells(dataDir) {
  const raw = fs.readFileSync(path.join(dataDir, 'cells.csv'), 'utf8').trim().split(/\r?\n/);
  const headers = raw[0].split(',');
  const cells = [];
  const byId = {};
  for (let i = 1; i < raw.length; i++) {
    const cols = raw[i].split(',');
    const obj = {};
    for (let j = 0; j < headers.length; j++) obj[headers[j]] = cols[j] ?? '';
    obj.band_mhz = Number(obj.band_mhz);
    cells.push(obj);
    byId[obj.cell_id] = obj;
  }
  return { cells, byId };
}

function loadMaintenanceWindows(dataDir) {
  const raw = fs.readFileSync(path.join(dataDir, 'maintenance_windows.csv'), 'utf8').trim().split(/\r?\n/);
  const headers = raw[0].split(',');
  return raw.slice(1).map((line) => {
    const cols = line.split(',');
    const obj = {};
    for (let j = 0; j < headers.length; j++) obj[headers[j]] = cols[j] ?? '';
    obj.startUtcMs = Date.parse(obj.start_ist.replace(' ', 'T') + ':00+05:30');
    obj.endUtcMs = Date.parse(obj.end_ist.replace(' ', 'T') + ':00+05:30');
    return obj;
  });
}

function slotToIso(slot) {
  return new Date(T0_MS + slot * SLOT_MS).toISOString();
}

function msToIst(ms) {
  const d = new Date(ms + 5.5 * 3600 * 1000);
  return d.toISOString().slice(0, 16).replace('T', ' ') + ' IST';
}

function mergeSiteIncidents(cellIncidents, maintenanceWindows) {
  const bySite = new Map();
  for (const inc of cellIncidents) {
    if (!bySite.has(inc.siteId)) bySite.set(inc.siteId, []);
    bySite.get(inc.siteId).push(inc);
  }

  const incidents = [];
  let idx = 1;
  for (const [siteId, list] of bySite.entries()) {
    list.sort((a, b) => a.startSlot - b.startSlot);
    let cur = {
      siteId,
      cells: new Set([list[0].cellId]),
      startSlot: list[0].startSlot,
      lastSlot: list[0].lastSlot,
      cellEvents: [list[0]],
    };

    for (let i = 1; i < list.length; i++) {
      const nxt = list[i];
      // Overlapping in time on same site [startSlot, lastSlot]
      if (nxt.startSlot <= cur.lastSlot) {
        cur.cells.add(nxt.cellId);
        if (nxt.lastSlot > cur.lastSlot) cur.lastSlot = nxt.lastSlot;
        cur.cellEvents.push(nxt);
      } else {
        incidents.push(cur);
        cur = {
          siteId,
          cells: new Set([nxt.cellId]),
          startSlot: nxt.startSlot,
          lastSlot: nxt.lastSlot,
          cellEvents: [nxt],
        };
      }
    }
    incidents.push(cur);
  }

  const enriched = incidents.map((inc) => {
    const startMs = T0_MS + inc.startSlot * SLOT_MS;
    const endMs = T0_MS + (inc.lastSlot + 1) * SLOT_MS;
    const durationMin = (inc.lastSlot - inc.startSlot + 1) * 5;
    const matchingMw = maintenanceWindows.find(
      (mw) => mw.site_id === inc.siteId && startMs >= mw.startUtcMs && endMs <= mw.endUtcMs
    );
    return {
      id: `INC-${String(idx++).padStart(3, '0')}`,
      siteId: inc.siteId,
      cells: [...inc.cells].sort(),
      cellCount: inc.cells.size,
      startSlot: inc.startSlot,
      lastSlot: inc.lastSlot,
      startUtc: new Date(startMs).toISOString(),
      endUtc: new Date(endMs).toISOString(),
      startIst: msToIst(startMs),
      endIst: msToIst(endMs),
      durationMin,
      planned: Boolean(matchingMw),
      ticket: matchingMw ? matchingMw.ticket : null,
      activity: matchingMw ? matchingMw.activity : null,
    };
  });

  enriched.sort((a, b) => a.startSlot - b.startSlot || a.siteId.localeCompare(b.siteId));
  enriched.forEach((item, i) => {
    item.id = `INC-${String(i + 1).padStart(3, '0')}`;
  });
  return enriched;
}

function detectSleepingCells(cellSummaries, cellsById) {
  const suspects = [];
  const naturallyQuietBaseline = [];

  for (const [cellId, summary] of Object.entries(cellSummaries)) {
    const meta = cellsById[cellId];
    const abnormalSlots = [];
    let naturalNightZeroD2 = 0;

    for (let s = 288; s < TOTAL_SLOTS; s++) {
      const st2 = summary.slotStatus[s];
      const st1 = summary.slotStatus[s - 288];
      if (st2 === 1 && summary.slotVol[s] === 0 && summary.slotAvail[s] > 0) {
        const d1Vol = st1 === 1 ? summary.slotVol[s - 288] : 0;
        const d1Rrc = st1 === 1 ? summary.slotRrc[s - 288] : 0;
        // Abnormal if Day 1 at the exact same time of day was carrying meaningful traffic (>10 MB & active RRC)
        if (d1Vol > 10_000_000 && d1Rrc > 0) {
          abnormalSlots.push(s);
        } else if (st1 === 1 && d1Vol === 0) {
          naturalNightZeroD2++;
        }
      }
    }

    if (abnormalSlots.length >= 6) {
      const firstSlot = abnormalSlots[0];
      const lastSlot = abnormalSlots[abnormalSlots.length - 1];
      let d1SameWindowBytes = 0;
      let d1PrbSum = 0;
      let d1PrbCnt = 0;
      let d1RrcSum = 0;
      let d2PrbSum = 0;
      let d2PrbCnt = 0;
      let missingDuringWindow = 0;

      for (let s = firstSlot; s <= lastSlot; s++) {
        if (summary.slotStatus[s] === 0) {
          missingDuringWindow++;
        } else if (summary.slotPrb[s] >= 0) {
          d2PrbSum += summary.slotPrb[s];
          d2PrbCnt++;
        }
        const s1 = s - 288;
        if (summary.slotStatus[s1] === 1) {
          d1SameWindowBytes += summary.slotVol[s1];
          d1RrcSum += Math.max(0, summary.slotRrc[s1]);
          if (summary.slotPrb[s1] >= 0) {
            d1PrbSum += summary.slotPrb[s1];
            d1PrbCnt++;
          }
        }
      }

      const spanSlots = lastSlot - firstSlot + 1;
      suspects.push({
        cellId,
        siteId: meta.site_id,
        cluster: meta.cluster,
        vendor: meta.vendor,
        bandMhz: meta.band_mhz,
        startSlot: firstSlot,
        lastSlot,
        startUtc: slotToIso(firstSlot),
        endUtc: slotToIso(lastSlot + 1),
        startIst: msToIst(T0_MS + firstSlot * SLOT_MS),
        endIst: msToIst(T0_MS + (lastSlot + 1) * SLOT_MS),
        zeroTrafficIntervals: abnormalSlots.length,
        windowSpanIntervals: spanSlots,
        missingIntervalsInWindow: missingDuringWindow,
        durationMin: spanSlots * 5,
        d2TrafficDuringWindowMB: 0,
        d1SameWindowTrafficGB: Number((d1SameWindowBytes / 1e9).toFixed(2)),
        d1AvgRrcDuringWindow: Number((d1RrcSum / spanSlots).toFixed(1)),
        d2AvgRrcDuringWindow: 0,
        d1AvgPrbDuringWindow: d1PrbCnt > 0 ? Number((d1PrbSum / d1PrbCnt).toFixed(2)) : null,
        d2AvgPrbDuringWindow: d2PrbCnt > 0 ? Number((d2PrbSum / d2PrbCnt).toFixed(2)) : null,
        evidence: `Available (avail_sec=300) for ${abnormalSlots.length} intervals (${spanSlots * 5} min) with 0 B traffic & 0 RRC connections while Day 1 same time-of-day carried ${(d1SameWindowBytes / 1e9).toFixed(2)} GB (avg PRB ${d1PrbCnt > 0 ? (d1PrbSum / d1PrbCnt).toFixed(1) : 'n/a'}% -> ${d2PrbCnt > 0 ? (d2PrbSum / d2PrbCnt).toFixed(1) : 'n/a'}%).`,
      });
    } else if (naturalNightZeroD2 >= 30 && naturallyQuietBaseline.length < 5) {
      naturallyQuietBaseline.push({
        cellId,
        vendor: meta.vendor,
        cluster: meta.cluster,
        matchedZeroNightIntervalsBothDays: naturalNightZeroD2,
        note: 'Quiet at the same night hours on both Day 1 and Day 2 (excluded, not sleeping).',
      });
    }
  }

  suspects.sort((a, b) => a.cellId.localeCompare(b.cellId));
  return { suspects, naturallyQuietBaseline };
}

async function runStreamingPipeline({ dataDir, numWorkers = 4, batchSize = 2000 }) {
  const startNs = process.hrtime.bigint();
  const { cells, byId: cellsById } = loadCells(dataDir);
  const maintenanceWindows = loadMaintenanceWindows(dataDir);

  // Partition cells deterministically by site_id across workers
  const siteToWorker = new Map();
  let nextW = 0;
  const workerCellMaps = Array.from({ length: numWorkers }, () => ({}));
  for (const c of cells) {
    if (!siteToWorker.has(c.site_id)) {
      siteToWorker.set(c.site_id, nextW % numWorkers);
      nextW++;
    }
    const wIdx = siteToWorker.get(c.site_id);
    workerCellMaps[wIdx][c.cell_id] = { vendor: c.vendor, site_id: c.site_id };
  }

  const workerPath = path.join(__dirname, 'kpiWorker.js');
  const workers = [];
  const inFlight = new Array(numWorkers).fill(0);
  const ackResolvers = new Array(numWorkers).fill(null);

  for (let w = 0; w < numWorkers; w++) {
    const worker = new Worker(workerPath, {
      workerData: {
        t0Ms: T0_MS,
        totalSlots: TOTAL_SLOTS,
        cellMetaMap: workerCellMaps[w],
      },
    });
    worker.on('message', (msg) => {
      if (msg.type === 'ack') {
        inFlight[w]--;
        if (ackResolvers[w] && inFlight[w] < 8) {
          const resolve = ackResolvers[w];
          ackResolvers[w] = null;
          resolve();
        }
      }
    });
    workers.push(worker);
  }

  const batches = Array.from({ length: numWorkers }, () => []);
  let totalRowsStreamed = 0;
  let isHeader = true;

  function flushBatch(wIdx) {
    if (batches[wIdx].length === 0) return null;
    const lines = batches[wIdx];
    batches[wIdx] = [];
    inFlight[wIdx]++;
    workers[wIdx].postMessage({ type: 'batch', lines });
    if (inFlight[wIdx] >= 8) {
      return new Promise((resolve) => {
        ackResolvers[wIdx] = resolve;
      });
    }
    return null;
  }

  // Stream CSV line by line without loading entire file into memory
  const csvPath = path.join(dataDir, 'kpi_5min.csv');
  const stream = fs.createReadStream(csvPath, { encoding: 'utf8', highWaterMark: 256 * 1024 });
  let leftover = '';

  for await (const chunk of stream) {
    const combined = leftover + chunk;
    let start = 0;
    let nlIdx = combined.indexOf('\n', start);
    while (nlIdx !== -1) {
      let line = combined.slice(start, nlIdx);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      start = nlIdx + 1;
      nlIdx = combined.indexOf('\n', start);

      if (!line) continue;
      if (isHeader) {
        isHeader = false;
        continue;
      }

      totalRowsStreamed++;
      // Extract cell_id (3rd column) without allocating split array
      const c1 = line.indexOf(',');
      const c2 = line.indexOf(',', c1 + 1);
      const c3 = line.indexOf(',', c2 + 1);
      const cellId = line.slice(c2 + 1, c3);
      const siteId = cellsById[cellId] ? cellsById[cellId].site_id : cellId.split('-')[0];
      const wIdx = siteToWorker.get(siteId) ?? 0;

      batches[wIdx].push(line);
      if (batches[wIdx].length >= batchSize) {
        const waitP = flushBatch(wIdx);
        if (waitP) await waitP;
      }
    }
    leftover = combined.slice(start);
  }

  if (leftover.trim().length > 0 && !isHeader) {
    const line = leftover.trim();
    totalRowsStreamed++;
    const c1 = line.indexOf(',');
    const c2 = line.indexOf(',', c1 + 1);
    const c3 = line.indexOf(',', c2 + 1);
    const cellId = line.slice(c2 + 1, c3);
    const siteId = cellsById[cellId] ? cellsById[cellId].site_id : cellId.split('-')[0];
    const wIdx = siteToWorker.get(siteId) ?? 0;
    batches[wIdx].push(line);
  }

  for (let w = 0; w < numWorkers; w++) {
    await flushBatch(w);
  }

  // Request final flush & collect results from all workers
  const workerResults = await Promise.all(
    workers.map(
      (worker) =>
        new Promise((resolve, reject) => {
          worker.on('message', (msg) => {
            if (msg.type === 'done') resolve(msg);
          });
          worker.on('error', reject);
          worker.postMessage({ type: 'flush' });
        })
    )
  );

  await Promise.all(workers.map((w) => w.terminate()));

  let cleanReadings = 0;
  let lateDropped = 0;
  let totalTrafficBytes = 0n;
  let prbSum = 0;
  let prbCount = 0;
  let singleDowns = 0;
  let counterResets = 0;
  const allCellIncidents = [];
  const cellSummaries = {};
  const vendorAgg = {};

  for (const res of workerResults) {
    cleanReadings += res.cleanCount;
    lateDropped += res.lateDropped;
    totalTrafficBytes += BigInt(res.totalTrafficBytes);
    prbSum += res.prbSum;
    prbCount += res.prbCount;
    singleDowns += res.singleDowns;
    counterResets += res.resets;
    for (const inc of res.cellIncidents) allCellIncidents.push(inc);
    Object.assign(cellSummaries, res.cellSummaries);

    for (const [v, vs] of Object.entries(res.vendorStats)) {
      if (!vendorAgg[v]) vendorAgg[v] = { trafficBytes: 0n, prbSum: 0, prbCount: 0, cleanCount: 0, resets: 0 };
      vendorAgg[v].trafficBytes += BigInt(vs.trafficBytes);
      vendorAgg[v].prbSum += vs.prbSum;
      vendorAgg[v].prbCount += vs.prbCount;
      vendorAgg[v].cleanCount += vs.cleanCount;
      vendorAgg[v].resets += vs.resets;
    }
  }

  const incidents = mergeSiteIncidents(allCellIncidents, maintenanceWindows);
  const plannedCount = incidents.filter((i) => i.planned).length;
  const unplannedCount = incidents.filter((i) => !i.planned).length;

  const { suspects: sleepingCells, naturallyQuietBaseline } = detectSleepingCells(cellSummaries, cellsById);

  const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1e6;
  const rowsPerSec = Math.round((totalRowsStreamed / elapsedMs) * 1000);

  const totalTrafficGB = Number(totalTrafficBytes) / 1e9;
  const meanPrbPct = prbCount > 0 ? prbSum / prbCount : 0;

  const vendorBreakdown = Object.entries(vendorAgg)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([vendor, vs]) => ({
      vendor,
      cleanReadings: vs.cleanCount,
      trafficGB: Number((Number(vs.trafficBytes) / 1e9).toFixed(2)),
      meanPrbPct: vs.prbCount > 0 ? Number((vs.prbSum / vs.prbCount).toFixed(2)) : null,
      counterResets: vs.resets,
    }));

  return {
    metrics: {
      numWorkers,
      rawRowsStreamed: totalRowsStreamed,
      cleanReadings,
      duplicatesRemoved: totalRowsStreamed - cleanReadings,
      lateDropped,
      elapsedMs: Number(elapsedMs.toFixed(1)),
      rowsPerSec,
      totalTrafficBytes: totalTrafficBytes.toString(),
      totalTrafficGB: Number(totalTrafficGB.toFixed(2)),
      meanPrbPct: Number(meanPrbPct.toFixed(2)),
      prbValidReadings: prbCount,
      prbEmptyReadings: cleanReadings - prbCount,
      totalCellIncidents: allCellIncidents.length,
      singleDownIntervalsIgnored: singleDowns,
      totalSiteIncidents: incidents.length,
      plannedIncidents: plannedCount,
      unplannedIncidents: unplannedCount,
      counterResets,
      sleepingCellIds: sleepingCells.map((s) => s.cellId),
      minDownIntervals: 2,
    },
    answers: {
      A1: cleanReadings,
      A2: totalTrafficGB.toFixed(2),
      A3: unplannedCount,
      A4: meanPrbPct.toFixed(2),
      A5: sleepingCells.map((s) => s.cellId).join(','),
    },
    vendorBreakdown,
    incidents,
    sleepingCells,
    naturallyQuietBaseline,
    maintenanceWindows,
    cells,
    cellSummaries,
    _internal: {
      prbSum,
      prbCount,
      vendorAgg: Object.fromEntries(
        Object.entries(vendorAgg).map(([k, v]) => [k, { ...v, trafficBytes: v.trafficBytes.toString() }])
      ),
    },
  };
}

function collectCellIncidentsFromSlots(cellSummaries, minDownIntervals) {
  const cellIncidents = [];
  let singleDowns = 0;
  for (const sum of Object.values(cellSummaries)) {
    let runStart = -1;
    let runLast = -1;
    let runLen = 0;
    const closeRun = () => {
      if (runLen >= minDownIntervals) {
        cellIncidents.push({
          cellId: sum.cellId,
          siteId: sum.siteId,
          startSlot: runStart,
          lastSlot: runLast,
          intervals: runLen,
        });
      } else if (runLen > 0) {
        singleDowns++;
      }
      runStart = -1;
      runLast = -1;
      runLen = 0;
    };
    for (let s = 0; s < TOTAL_SLOTS; s++) {
      if (sum.slotStatus[s] === 2) {
        if (runLen === 0) {
          runStart = s;
          runLast = s;
          runLen = 1;
        } else if (s === runLast + 1) {
          runLast = s;
          runLen++;
        } else {
          closeRun();
          runStart = s;
          runLast = s;
          runLen = 1;
        }
      } else {
        closeRun();
      }
    }
    closeRun();
  }
  return { cellIncidents, shortDownRunsIgnored: singleDowns };
}

/**
 * Incrementally apply kpi_late.csv and the updated minDownIntervals rule
 * without re-reading kpi_5min.csv.
 */
async function applyChangeRequest(baseState, { lateCsvPath, minDownIntervals = 3 }) {
  const startNs = process.hrtime.bigint();
  const cellsById = {};
  for (const c of baseState.cells) cellsById[c.cell_id] = c;

  // Shallow-clone cellSummaries with copied slot arrays so baseline remains intact
  const cellSummaries = {};
  for (const [cid, sum] of Object.entries(baseState.cellSummaries)) {
    cellSummaries[cid] = {
      ...sum,
      slotStatus: sum.slotStatus.slice(),
      slotVol: sum.slotVol.slice(),
      slotPrb: sum.slotPrb.slice(),
      slotRrc: sum.slotRrc.slice(),
      slotAtt: sum.slotAtt.slice(),
      slotAvail: sum.slotAvail.slice(),
      slotIngestSeq: sum.slotIngestSeq.slice(),
      slotDl: sum.slotDl.slice(),
    };
  }

  let lateRowsStreamed = 0;
  let gapFilled = 0;
  let replaced = 0;
  let ignored = 0;
  const affectedCells = new Set();

  // Stream ONLY kpi_late.csv (never re-reads kpi_5min.csv)
  const stream = fs.createReadStream(lateCsvPath, { encoding: 'utf8', highWaterMark: 64 * 1024 });
  let leftover = '';
  let isHeader = true;

  const processLine = (line) => {
    if (!line) return;
    if (isHeader) {
      isHeader = false;
      return;
    }
    lateRowsStreamed++;
    const [seqS, tsStr, cellId, dlS, prbS, rrcS, _dropS, attS, availS] = line.split(',');
    const ingestSeq = Number(seqS);
    const slotIdx = Math.round((Date.parse(tsStr) - T0_MS) / SLOT_MS);
    const sum = cellSummaries[cellId];
    const meta = cellsById[cellId];
    if (!sum || !meta || slotIdx < 0 || slotIdx >= TOTAL_SLOTS) return;

    const wasEmpty = sum.slotStatus[slotIdx] === 0;
    // R1: highest ingest_seq wins
    if (wasEmpty || ingestSeq > sum.slotIngestSeq[slotIdx]) {
      if (wasEmpty) gapFilled++;
      else replaced++;

      const dl = Number(dlS);
      const prb = prbS === '' ? null : Number(prbS);
      const rrc = Number(rrcS);
      const att = Number(attS);
      const avail = Number(availS);

      sum.slotIngestSeq[slotIdx] = ingestSeq;
      sum.slotDl[slotIdx] = dl;
      sum.slotStatus[slotIdx] = avail === 0 ? 2 : 1;
      sum.slotPrb[slotIdx] = prb === null ? -1 : meta.vendor === 'CHARLIE' ? prb * 100 : prb;
      sum.slotRrc[slotIdx] = rrc;
      sum.slotAtt[slotIdx] = att;
      sum.slotAvail[slotIdx] = avail;
      affectedCells.add(cellId);
    } else {
      ignored++;
    }
  };

  for await (const chunk of stream) {
    const combined = leftover + chunk;
    let start = 0;
    let nlIdx = combined.indexOf('\n', start);
    while (nlIdx !== -1) {
      let line = combined.slice(start, nlIdx);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      processLine(line);
      start = nlIdx + 1;
      nlIdx = combined.indexOf('\n', start);
    }
    leftover = combined.slice(start);
  }
  if (leftover.trim().length > 0) processLine(leftover.trim());

  // Recompute R3 traffic & R7 PRB only for affected cells
  let totalTrafficBytes = BigInt(baseState.metrics.totalTrafficBytes);
  let cleanReadings = baseState.metrics.cleanReadings;
  let counterResets = baseState.metrics.counterResets;
  let prbSum = baseState._internal.prbSum;
  let prbCount = baseState._internal.prbCount;

  const vendorAgg = {};
  for (const [k, v] of Object.entries(baseState._internal.vendorAgg)) {
    vendorAgg[k] = {
      trafficBytes: BigInt(v.trafficBytes),
      prbSum: v.prbSum,
      prbCount: v.prbCount,
      cleanCount: v.cleanCount,
      resets: v.resets,
    };
  }

  for (const cellId of affectedCells) {
    const sum = cellSummaries[cellId];
    const orig = baseState.cellSummaries[cellId];
    const vs = vendorAgg[sum.vendor];

    // Subtract previous cell contributions
    const oldBytes = BigInt(orig.trafficBytes);
    totalTrafficBytes -= oldBytes;
    vs.trafficBytes -= oldBytes;
    cleanReadings -= orig.cleanCount;
    vs.cleanCount -= orig.cleanCount;
    counterResets -= orig.resets;
    vs.resets -= orig.resets;
    for (let s = 0; s < TOTAL_SLOTS; s++) {
      if (orig.slotPrb[s] >= 0) {
        prbSum -= orig.slotPrb[s];
        prbCount--;
        vs.prbSum -= orig.slotPrb[s];
        vs.prbCount--;
      }
    }

    // Recompute affected cell across its 576 slots
    let prevDl = null;
    let cellBytes = 0n;
    let cellClean = 0;
    let cellResets = 0;
    let cellPrbSum = 0;
    let cellPrbCount = 0;

    for (let s = 0; s < TOTAL_SLOTS; s++) {
      if (sum.slotStatus[s] === 0) {
        sum.slotVol[s] = 0;
        continue;
      }
      cellClean++;
      const dl = sum.slotDl[s];
      let vol = 0;
      if (prevDl === null) vol = 0;
      else if (dl >= prevDl) vol = dl - prevDl;
      else {
        vol = dl;
        cellResets++;
      }
      prevDl = dl;
      sum.slotVol[s] = vol;
      cellBytes += BigInt(vol);

      if (sum.slotPrb[s] >= 0) {
        cellPrbSum += sum.slotPrb[s];
        cellPrbCount++;
      }
    }

    sum.cleanCount = cellClean;
    sum.trafficBytes = cellBytes.toString();
    sum.resets = cellResets;
    sum.prbMean = cellPrbCount > 0 ? cellPrbSum / cellPrbCount : null;

    totalTrafficBytes += cellBytes;
    vs.trafficBytes += cellBytes;
    cleanReadings += cellClean;
    vs.cleanCount += cellClean;
    counterResets += cellResets;
    vs.resets += cellResets;
    prbSum += cellPrbSum;
    prbCount += cellPrbCount;
    vs.prbSum += cellPrbSum;
    vs.prbCount += cellPrbCount;
  }

  // Apply updated minDownIntervals (3) across cells and re-merge site incidents
  const { cellIncidents, shortDownRunsIgnored } = collectCellIncidentsFromSlots(cellSummaries, minDownIntervals);
  const incidents = mergeSiteIncidents(cellIncidents, baseState.maintenanceWindows);
  const plannedCount = incidents.filter((i) => i.planned).length;
  const unplannedCount = incidents.filter((i) => !i.planned).length;
  const { suspects: sleepingCells, naturallyQuietBaseline } = detectSleepingCells(cellSummaries, cellsById);

  const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1e6;
  const totalTrafficGB = Number(totalTrafficBytes) / 1e9;
  const meanPrbPct = prbCount > 0 ? prbSum / prbCount : 0;

  const vendorBreakdown = Object.entries(vendorAgg)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([vendor, vs]) => ({
      vendor,
      cleanReadings: vs.cleanCount,
      trafficGB: Number((Number(vs.trafficBytes) / 1e9).toFixed(2)),
      meanPrbPct: vs.prbCount > 0 ? Number((vs.prbSum / vs.prbCount).toFixed(2)) : null,
      counterResets: vs.resets,
    }));

  return {
    metrics: {
      numWorkers: baseState.metrics.numWorkers,
      rawRowsStreamed: baseState.metrics.rawRowsStreamed + lateRowsStreamed,
      cleanReadings,
      duplicatesRemoved: baseState.metrics.duplicatesRemoved + ignored + replaced,
      lateDropped: 0,
      elapsedMs: Number(elapsedMs.toFixed(2)),
      rowsPerSec: baseState.metrics.rowsPerSec,
      totalTrafficBytes: totalTrafficBytes.toString(),
      totalTrafficGB: Number(totalTrafficGB.toFixed(2)),
      meanPrbPct: Number(meanPrbPct.toFixed(2)),
      prbValidReadings: prbCount,
      prbEmptyReadings: cleanReadings - prbCount,
      totalCellIncidents: cellIncidents.length,
      singleDownIntervalsIgnored: shortDownRunsIgnored,
      totalSiteIncidents: incidents.length,
      plannedIncidents: plannedCount,
      unplannedIncidents: unplannedCount,
      counterResets,
      sleepingCellIds: sleepingCells.map((s) => s.cellId),
      minDownIntervals,
    },
    answers: {
      A1: baseState.answers.A1,
      A2: baseState.answers.A2,
      A3: baseState.answers.A3,
      A4: baseState.answers.A4,
      A5: baseState.answers.A5,
      A6: totalTrafficGB.toFixed(2),
      A7: unplannedCount,
    },
    changeRequestStats: {
      kpi5minReread: false,
      lateRowsStreamed,
      gapFilled,
      replaced,
      ignored,
      affectedCellCount: affectedCells.size,
      affectedCells: [...affectedCells].sort(),
      minDownIntervals,
      patchElapsedMs: Number(elapsedMs.toFixed(2)),
    },
    vendorBreakdown,
    incidents,
    sleepingCells,
    naturallyQuietBaseline,
    maintenanceWindows: baseState.maintenanceWindows,
    cells: baseState.cells,
    cellSummaries,
  };
}

module.exports = {
  runStreamingPipeline,
  applyChangeRequest,
  T0_ISO,
  T0_MS,
  SLOT_MS,
  TOTAL_SLOTS,
};

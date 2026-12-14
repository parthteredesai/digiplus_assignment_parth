const { parentPort, workerData } = require('worker_threads');

const { t0Ms, totalSlots, cellMetaMap } = workerData;
const SLOT_MS = 300000;
const WATERMARK_LAG_SLOTS = 24; // R2: rows arrive at most 2 hours (24 * 5min) late

// Per-cell bounded sliding window + incremental accumulators
const cellStates = new Map();

function getOrCreateCellState(cellId) {
  let st = cellStates.get(cellId);
  if (!st) {
    const meta = cellMetaMap[cellId] || { vendor: 'UNKNOWN', site_id: cellId.split('-')[0] };
    st = {
      cellId,
      siteId: meta.site_id,
      vendor: meta.vendor,
      window: new Map(), // slotIdx -> { ingestSeq, dl, prb, rrc, drop, att, avail }
      prevDl: null,
      lastFlushedSlot: -1,
      cleanCount: 0,
      lateDropped: 0,
      trafficBytes: 0n,
      prbSum: 0,
      prbCount: 0,
      // Compact 576-slot arrays for console + sleeping detection
      // statusCode: 0=missing, 1=ok, 2=down(avail==0)
      slotStatus: new Uint8Array(totalSlots),
      slotVol: new Float64Array(totalSlots),
      slotPrb: new Float32Array(totalSlots).fill(-1),
      slotRrc: new Int32Array(totalSlots).fill(-1),
      slotAtt: new Int32Array(totalSlots).fill(-1),
      slotAvail: new Int16Array(totalSlots).fill(-1),
      slotIngestSeq: new Int32Array(totalSlots),
      slotDl: new Float64Array(totalSlots).fill(-1),
      // Incident tracking (R4 & R5)
      downRunStartSlot: -1,
      downRunLastSlot: -1,
      downRunCount: 0,
      cellIncidents: [],
      singleDowns: 0,
      resets: 0,
    };
    cellStates.set(cellId, st);
  }
  return st;
}

function closeDownRun(st) {
  if (st.downRunCount >= 2) {
    st.cellIncidents.push({
      cellId: st.cellId,
      siteId: st.siteId,
      startSlot: st.downRunStartSlot,
      lastSlot: st.downRunLastSlot,
      intervals: st.downRunCount,
    });
  } else if (st.downRunCount === 1) {
    st.singleDowns++;
  }
  st.downRunStartSlot = -1;
  st.downRunLastSlot = -1;
  st.downRunCount = 0;
}

function flushSlot(st, slotIdx, row) {
  st.cleanCount++;

  // R3: Traffic delta in time order
  let vol = 0;
  if (st.prevDl === null) {
    vol = 0; // first reading counts as zero
  } else if (row.dl >= st.prevDl) {
    vol = row.dl - st.prevDl;
  } else {
    vol = row.dl; // counter restart
    st.resets++;
  }
  st.prevDl = row.dl;
  st.trafficBytes += BigInt(vol);

  // R7: PRB percentage 0..100, CHARLIE reports 0..1 fraction
  let prbNorm = -1;
  if (row.prb !== null) {
    prbNorm = st.vendor === 'CHARLIE' ? row.prb * 100 : row.prb;
    st.prbSum += prbNorm;
    st.prbCount++;
  }

  // Record compact slot data
  st.slotStatus[slotIdx] = row.avail === 0 ? 2 : 1;
  st.slotVol[slotIdx] = vol;
  st.slotPrb[slotIdx] = prbNorm;
  st.slotRrc[slotIdx] = row.rrc;
  st.slotAtt[slotIdx] = row.att;
  st.slotAvail[slotIdx] = row.avail;
  st.slotIngestSeq[slotIdx] = row.ingestSeq;
  st.slotDl[slotIdx] = row.dl;

  // R4 & R5: Down only when avail_sec === 0; 2+ consecutive slots
  if (row.avail === 0) {
    if (st.downRunCount === 0) {
      st.downRunStartSlot = slotIdx;
      st.downRunLastSlot = slotIdx;
      st.downRunCount = 1;
    } else if (slotIdx === st.downRunLastSlot + 1) {
      st.downRunLastSlot = slotIdx;
      st.downRunCount++;
    } else {
      closeDownRun(st);
      st.downRunStartSlot = slotIdx;
      st.downRunLastSlot = slotIdx;
      st.downRunCount = 1;
    }
  } else {
    closeDownRun(st);
  }
}

function evictUpTo(targetSlotExclusive) {
  if (targetSlotExclusive <= 0) return;
  for (const st of cellStates.values()) {
    if (st.window.size === 0) continue;
    const readySlots = [];
    for (const slotIdx of st.window.keys()) {
      if (slotIdx < targetSlotExclusive) readySlots.push(slotIdx);
    }
    if (readySlots.length === 0) continue;
    readySlots.sort((a, b) => a - b);
    for (const s of readySlots) {
      const row = st.window.get(s);
      st.window.delete(s);
      flushSlot(st, s, row);
      st.lastFlushedSlot = s;
    }
  }
}

let watermarkSlot = -1;
let rowsProcessed = 0;

parentPort.on('message', (msg) => {
  if (msg.type === 'batch') {
    const lines = msg.lines;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const c1 = line.indexOf(',');
      const c2 = line.indexOf(',', c1 + 1);
      const c3 = line.indexOf(',', c2 + 1);
      const c4 = line.indexOf(',', c3 + 1);
      const c5 = line.indexOf(',', c4 + 1);
      const c6 = line.indexOf(',', c5 + 1);
      const c7 = line.indexOf(',', c6 + 1);
      const c8 = line.indexOf(',', c7 + 1);

      const ingestSeq = Number(line.slice(0, c1));
      const tsStr = line.slice(c1 + 1, c2);
      const cellId = line.slice(c2 + 1, c3);
      const dl = Number(line.slice(c3 + 1, c4));
      const prbStr = line.slice(c4 + 1, c5);
      const prb = prbStr === '' ? null : Number(prbStr);
      const rrc = Number(line.slice(c5 + 1, c6));
      const drop = Number(line.slice(c6 + 1, c7));
      const att = Number(line.slice(c7 + 1, c8));
      const avail = Number(line.slice(c8 + 1));

      const slotIdx = Math.round((Date.parse(tsStr) - t0Ms) / SLOT_MS);
      if (slotIdx > watermarkSlot) watermarkSlot = slotIdx;

      const st = getOrCreateCellState(cellId);
      if (slotIdx <= st.lastFlushedSlot) {
        st.lateDropped++;
        continue;
      }

      const prev = st.window.get(slotIdx);
      // R1: highest ingest_seq wins
      if (!prev || ingestSeq > prev.ingestSeq) {
        st.window.set(slotIdx, { ingestSeq, dl, prb, rrc, drop, att, avail });
      }
      rowsProcessed++;
    }

    // Evict rows safely behind the 2-hour watermark (R2)
    const safeSlot = watermarkSlot - WATERMARK_LAG_SLOTS;
    if (safeSlot > 0) {
      evictUpTo(safeSlot);
    }

    parentPort.postMessage({ type: 'ack', processed: lines.length });
  } else if (msg.type === 'flush') {
    evictUpTo(totalSlots + 1);

    let cleanCount = 0;
    let lateDropped = 0;
    let totalTrafficBytes = 0n;
    let prbSum = 0;
    let prbCount = 0;
    let singleDowns = 0;
    let resets = 0;
    const cellIncidents = [];
    const cellSummaries = {};
    const vendorStats = {};

    for (const st of cellStates.values()) {
      closeDownRun(st);
      cleanCount += st.cleanCount;
      lateDropped += st.lateDropped;
      totalTrafficBytes += st.trafficBytes;
      prbSum += st.prbSum;
      prbCount += st.prbCount;
      singleDowns += st.singleDowns;
      resets += st.resets;
      for (const inc of st.cellIncidents) cellIncidents.push(inc);

      if (!vendorStats[st.vendor]) {
        vendorStats[st.vendor] = { trafficBytes: 0n, prbSum: 0, prbCount: 0, cleanCount: 0, resets: 0 };
      }
      const vs = vendorStats[st.vendor];
      vs.trafficBytes += st.trafficBytes;
      vs.prbSum += st.prbSum;
      vs.prbCount += st.prbCount;
      vs.cleanCount += st.cleanCount;
      vs.resets += st.resets;

      cellSummaries[st.cellId] = {
        cellId: st.cellId,
        siteId: st.siteId,
        vendor: st.vendor,
        cleanCount: st.cleanCount,
        trafficBytes: st.trafficBytes.toString(),
        prbMean: st.prbCount > 0 ? st.prbSum / st.prbCount : null,
        resets: st.resets,
        slotStatus: Array.from(st.slotStatus),
        slotVol: Array.from(st.slotVol),
        slotPrb: Array.from(st.slotPrb),
        slotRrc: Array.from(st.slotRrc),
        slotAtt: Array.from(st.slotAtt),
        slotAvail: Array.from(st.slotAvail),
        slotIngestSeq: Array.from(st.slotIngestSeq),
        slotDl: Array.from(st.slotDl),
      };
    }

    // Serialize BigInt fields as strings for structured clone compatibility
    const vendorOut = {};
    for (const [v, vs] of Object.entries(vendorStats)) {
      vendorOut[v] = {
        trafficBytes: vs.trafficBytes.toString(),
        prbSum: vs.prbSum,
        prbCount: vs.prbCount,
        cleanCount: vs.cleanCount,
        resets: vs.resets,
      };
    }

    parentPort.postMessage({
      type: 'done',
      rowsProcessed,
      cleanCount,
      lateDropped,
      totalTrafficBytes: totalTrafficBytes.toString(),
      prbSum,
      prbCount,
      singleDowns,
      resets,
      cellIncidents,
      vendorStats: vendorOut,
      cellSummaries,
    });
  }
});

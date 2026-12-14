import React, { useEffect, useMemo, useRef, useState } from 'react';

const STATUS_COLORS = {
  '0': '#283345', // missing row (dark grey, not an outage)
  '1': '#57d18c', // available / healthy (mint green)
  '2': '#ff6b63', // down avail_sec=0 (coral red)
  '3': '#f59e0b', // sleeping cell window (amber)
  '4': '#1a2230', // decommissioned expected silence
};

const STATUS_LABELS = {
  '0': 'Missing row (not an outage)',
  '1': 'Available (healthy)',
  '2': 'Down (avail_sec = 0)',
  '3': 'Sleeping (avail > 0, 0 traffic)',
  '4': 'Decommissioned (expected silence)',
};

const ZOOM_PRESETS = {
  full: { label: 'Full 48h (Compact)', sq: 3, gap: 1, rowH: 6, siteGap: 4 },
  medium: { label: 'Medium Squares (8px)', sq: 8, gap: 2, rowH: 13, siteGap: 8 },
  square: { label: 'Detailed Squares (12px)', sq: 12, gap: 3, rowH: 18, siteGap: 12 },
};

const TIME_WINDOWS = [
  { id: 'all', label: 'All 48h (0–576)', start: 0, end: 576 },
  { id: 'd1', label: 'Day 1 (Dec 7 UTC)', start: 0, end: 288 },
  { id: 'd2', label: 'Day 2 (Dec 8 UTC)', start: 288, end: 576 },
  { id: 'n1', label: 'Night 1 Maint (19:00–01:00Z)', start: 228, end: 300 },
  { id: 'n2', label: 'Night 2 Maint (19:00–24:00Z)', start: 516, end: 576 },
];

export default function HeatmapCanvas({ heatmap, onSelectCell }) {
  const canvasRef = useRef(null);
  const [filterMode, setFilterMode] = useState('all');
  const [vendorFilter, setVendorFilter] = useState('ALL');
  const [sortMode, setSortMode] = useState('anomalies');
  const [zoomKey, setZoomKey] = useState('square');
  const [windowId, setWindowId] = useState('n1');
  const [search, setSearch] = useState('');
  const [hoverInfo, setHoverInfo] = useState(null);

  const zoom = ZOOM_PRESETS[zoomKey];
  const timeWin = TIME_WINDOWS.find((w) => w.id === windowId) || TIME_WINDOWS[0];
  const visibleSlots = timeWin.end - timeWin.start;

  // Group cells by site (3 cells per site) so site-level planned windows & incident underlines align cleanly
  const orderedCells = useMemo(() => {
    if (!heatmap?.cells) return [];
    const q = search.trim().toLowerCase();

    // Group into sites first
    const siteMap = new Map();
    for (const c of heatmap.cells) {
      if (!siteMap.has(c.siteId)) siteMap.set(c.siteId, []);
      siteMap.get(c.siteId).push(c);
    }

    let sites = Array.from(siteMap.entries()).map(([siteId, list]) => {
      list.sort((a, b) => a.cellId.localeCompare(b.cellId));
      const hasUnplanned = list.some((c) => c.hasUnplannedIncident);
      const hasIncident = list.some((c) => c.hasIncident);
      const hasSleeping = list.some((c) => c.isSleeping);
      const hasMaint = (heatmap.maintenanceWindows || []).some((m) => m.siteId === siteId);
      const hasDecomm = list.some((c) => c.status === 'decommissioned');
      const score = (hasUnplanned ? 100 : 0) + (hasIncident ? 50 : 0) + (hasSleeping ? 40 : 0) + (hasMaint ? 20 : 0);
      return { siteId, list, hasUnplanned, hasIncident, hasSleeping, hasMaint, hasDecomm, score };
    });

    sites = sites.filter((s) => {
      if (filterMode === 'unplanned' && !s.hasUnplanned) return false;
      if (filterMode === 'incidents' && !s.hasIncident && !s.hasMaint) return false;
      if (filterMode === 'sleeping' && !s.hasSleeping) return false;
      if (filterMode === 'decommissioned' && !s.hasDecomm) return false;
      if (vendorFilter !== 'ALL' && !s.list.some((c) => c.vendor === vendorFilter)) return false;
      if (
        q &&
        !s.siteId.toLowerCase().includes(q) &&
        !s.list.some((c) => c.cellId.toLowerCase().includes(q) || c.cluster.toLowerCase().includes(q))
      ) {
        return false;
      }
      return true;
    });

    if (sortMode === 'anomalies') {
      sites.sort((a, b) => b.score - a.score || a.siteId.localeCompare(b.siteId));
    } else {
      sites.sort((a, b) => a.siteId.localeCompare(b.siteId));
    }

    return sites.flatMap((s) => s.list);
  }, [heatmap, filterMode, vendorFilter, sortMode, search]);

  const labelWidth = 104;
  const headerHeight = 28;
  const stepX = zoom.sq + zoom.gap;
  const width = labelWidth + visibleSlots * stepX + 16;

  // Compute y position for each cell row, adding siteGap between every 3-cell site block
  const rowLayout = useMemo(() => {
    const positions = [];
    let y = headerHeight + 6;
    let prevSite = null;
    for (let i = 0; i < orderedCells.length; i++) {
      const c = orderedCells[i];
      if (prevSite !== null && c.siteId !== prevSite) {
        y += zoom.siteGap;
      }
      positions.push({ cell: c, y });
      y += zoom.rowH;
      prevSite = c.siteId;
    }
    return { positions, totalHeight: y + 16 };
  }, [orderedCells, zoom, headerHeight]);

  // Index maintenance windows and incidents by siteId
  const mwBySite = useMemo(() => {
    const map = new Map();
    for (const mw of heatmap?.maintenanceWindows || []) {
      if (!map.has(mw.siteId)) map.set(mw.siteId, []);
      map.get(mw.siteId).push(mw);
    }
    return map;
  }, [heatmap]);

  const incBySite = useMemo(() => {
    const map = new Map();
    for (const inc of heatmap?.incidents || []) {
      if (!map.has(inc.siteId)) map.set(inc.siteId, []);
      map.get(inc.siteId).push(inc);
    }
    return map;
  }, [heatmap]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || rowLayout.positions.length === 0) return;
    const ctx = canvas.getContext('2d');
    const height = rowLayout.totalHeight;

    ctx.fillStyle = '#0c111b';
    ctx.fillRect(0, 0, width, height);

    // Header bar with time ticks
    ctx.fillStyle = '#111827';
    ctx.fillRect(0, 0, width, headerHeight);
    ctx.fillStyle = '#94a3b8';
    ctx.font = '11px ui-monospace, monospace';
    ctx.fillText('SITE / CELL', 10, 18);

    const t0Ms = Date.parse(heatmap.t0Iso);
    const tickIntervalSlots = zoomKey === 'square' ? 12 : zoomKey === 'medium' ? 24 : 72; // 1h, 2h, or 6h
    for (let s = timeWin.start; s < timeWin.end; s += tickIntervalSlots) {
      const x = labelWidth + (s - timeWin.start) * stepX;
      const d = new Date(t0Ms + s * 300000);
      const ist = new Date(t0Ms + s * 300000 + 5.5 * 3600 * 1000);
      const lbl =
        zoomKey === 'full'
          ? d.toISOString().slice(5, 16).replace('T', ' ') + 'Z'
          : ist.toISOString().slice(11, 16) + ' IST';
      ctx.fillStyle = '#1e293b';
      ctx.fillRect(x, headerHeight, 1, height - headerHeight);
      ctx.fillStyle = '#cbd5e1';
      ctx.fillText(lbl, x + 2, 18);
    }

    // Group row positions into site blocks for planned window overlays + unplanned underline bars
    let idx = 0;
    while (idx < rowLayout.positions.length) {
      const siteId = rowLayout.positions[idx].cell.siteId;
      let endIdx = idx;
      while (
        endIdx + 1 < rowLayout.positions.length &&
        rowLayout.positions[endIdx + 1].cell.siteId === siteId
      ) {
        endIdx++;
      }

      const siteTopY = rowLayout.positions[idx].y - 3;
      const lastRowY = rowLayout.positions[endIdx].y;
      const siteBottomY = lastRowY + zoom.sq + 3;

      // 1. Draw warm brown shaded backdrop for approved maintenance windows (planned window)
      const mws = mwBySite.get(siteId) || [];
      for (const mw of mws) {
        const s0 = Math.max(timeWin.start, mw.startSlot);
        const s1 = Math.min(timeWin.end, mw.endSlot);
        if (s1 > s0) {
          const x = labelWidth + (s0 - timeWin.start) * stepX - 2;
          const w = (s1 - s0) * stepX - zoom.gap + 4;
          ctx.fillStyle = 'rgba(180, 118, 42, 0.28)';
          ctx.fillRect(x, siteTopY, w, siteBottomY - siteTopY);
          ctx.strokeStyle = 'rgba(217, 152, 67, 0.5)';
          ctx.lineWidth = 1;
          ctx.strokeRect(x + 0.5, siteTopY + 0.5, Math.max(1, w - 1), siteBottomY - siteTopY - 1);
        }
      }

      // 2. Draw cell labels and 5-minute squares
      for (let r = idx; r <= endIdx; r++) {
        const { cell, y } = rowLayout.positions[r];
        if (zoom.rowH >= 12 || r === idx) {
          ctx.fillStyle = cell.isSleeping
            ? '#fbbf24'
            : cell.hasUnplannedIncident
            ? '#fca5a5'
            : '#94a3b8';
          ctx.font = zoom.rowH >= 14 ? '11px ui-monospace, monospace' : '9px ui-monospace, monospace';
          const textY = y + Math.min(zoom.sq, 10);
          ctx.fillText(zoom.rowH >= 12 ? cell.cellId : cell.siteId, 10, textY);
        }

        const tl = cell.timeline;
        for (let s = timeWin.start; s < timeWin.end; s++) {
          const ch = tl[s];
          const x = labelWidth + (s - timeWin.start) * stepX;
          ctx.fillStyle = STATUS_COLORS[ch] || '#283345';
          if (zoom.sq >= 8) {
            ctx.beginPath();
            ctx.roundRect(x, y, zoom.sq, zoom.sq, 2);
            ctx.fill();
          } else {
            ctx.fillRect(x, y, zoom.sq, zoom.sq);
          }
        }
      }

      // 3. Draw white underline bar beneath unplanned incidents (matching the reference diagram!)
      const incs = incBySite.get(siteId) || [];
      for (const inc of incs) {
        if (inc.planned) continue;
        const s0 = Math.max(timeWin.start, inc.startSlot);
        const s1 = Math.min(timeWin.end - 1, inc.lastSlot);
        if (s1 >= s0) {
          const x = labelWidth + (s0 - timeWin.start) * stepX;
          const w = (s1 - s0 + 1) * stepX - zoom.gap;
          ctx.fillStyle = '#f8fafc';
          ctx.fillRect(x, siteBottomY + 1, Math.max(2, w), 2);
        }
      }

      idx = endIdx + 1;
    }
  }, [rowLayout, width, heatmap, zoom, zoomKey, timeWin, visibleSlots, stepX, mwBySite, incBySite]);

  function findRowAtY(y) {
    for (let i = 0; i < rowLayout.positions.length; i++) {
      const r = rowLayout.positions[i];
      if (y >= r.y - 2 && y <= r.y + zoom.sq + 2) return r;
    }
    return null;
  }

  function handleMouseMove(e) {
    const canvas = canvasRef.current;
    if (!canvas || rowLayout.positions.length === 0) return;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    if (y < headerHeight || x < labelWidth) {
      setHoverInfo(null);
      return;
    }
    const row = findRowAtY(y);
    const relSlot = Math.floor((x - labelWidth) / stepX);
    const slotIdx = timeWin.start + relSlot;
    if (!row || relSlot < 0 || slotIdx >= timeWin.end) {
      setHoverInfo(null);
      return;
    }
    const cell = row.cell;
    const code = cell.timeline[slotIdx];
    const tsMs = Date.parse(heatmap.t0Iso) + slotIdx * 300000;
    const utc = new Date(tsMs).toISOString().slice(0, 16).replace('T', ' ') + 'Z';
    const ist = new Date(tsMs + 5.5 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' IST';
    const mw = (mwBySite.get(cell.siteId) || []).find((m) => slotIdx >= m.startSlot && slotIdx < m.endSlot);
    const inc = (incBySite.get(cell.siteId) || []).find((i) => slotIdx >= i.startSlot && slotIdx <= i.lastSlot);

    setHoverInfo({
      x: e.clientX + 14,
      y: e.clientY + 14,
      cell,
      utc,
      ist,
      statusText: STATUS_LABELS[code] || 'Unknown',
      mw,
      inc,
    });
  }

  function handleClick(e) {
    const canvas = canvasRef.current;
    if (!canvas || rowLayout.positions.length === 0) return;
    const rect = canvas.getBoundingClientRect();
    const y = e.clientY - rect.top;
    if (y < headerHeight) return;
    const row = findRowAtY(y);
    if (row) onSelectCell(row.cell.cellId);
  }

  return (
    <div className="panel">
      <div className="panel-header">
        <div>
          <h3 className="panel-title">
            480-Cell Network Map ({orderedCells.length} / {heatmap?.cellCount || 480} cells · 5-min squares)
          </h3>
          <span style={{ fontSize: 12, color: 'var(--muted)' }}>
            Grouped by site (3 cells/tower). Shaded brown = approved planned window; white underline = unplanned incident. Click any cell to inspect 48h telemetry.
          </span>
        </div>
        <div className="controls">
          <select className="select" value={zoomKey} onChange={(e) => {
            const val = e.target.value;
            setZoomKey(val);
            if (val === 'full') setWindowId('all');
          }}>
            {Object.entries(ZOOM_PRESETS).map(([k, v]) => (
              <option key={k} value={k}>{v.label}</option>
            ))}
          </select>
          <select className="select" value={windowId} onChange={(e) => setWindowId(e.target.value)}>
            {TIME_WINDOWS.map((w) => (
              <option key={w.id} value={w.id}>{w.label}</option>
            ))}
          </select>
          <select className="select" value={filterMode} onChange={(e) => setFilterMode(e.target.value)}>
            <option value="all">All 480 Cells</option>
            <option value="incidents">Incident & Maintenance Sites</option>
            <option value="unplanned">Unplanned Incident Sites</option>
            <option value="sleeping">Sleeping Suspects (6)</option>
            <option value="decommissioned">Decommissioned (6)</option>
          </select>
          <select className="select" value={sortMode} onChange={(e) => setSortMode(e.target.value)}>
            <option value="anomalies">Sort: Anomalies First</option>
            <option value="site">Sort: Site ID</option>
          </select>
          <select className="select" value={vendorFilter} onChange={(e) => setVendorFilter(e.target.value)}>
            <option value="ALL">All Vendors</option>
            <option value="ALPHA">ALPHA</option>
            <option value="BRAVO">BRAVO</option>
            <option value="CHARLIE">CHARLIE</option>
          </select>
          <input
            className="input"
            placeholder="Search cell / site / cluster..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
      </div>

      <div className="legend">
        <span className="legend-item"><span className="swatch" style={{ background: STATUS_COLORS['1'] }} /> Available</span>
        <span className="legend-item"><span className="swatch" style={{ background: STATUS_COLORS['2'] }} /> Cell off (avail_sec = 0)</span>
        <span className="legend-item"><span className="swatch" style={{ background: STATUS_COLORS['3'] }} /> Sleeping cell</span>
        <span className="legend-item"><span className="swatch" style={{ background: STATUS_COLORS['0'] }} /> Missing row (not outage)</span>
        <span className="legend-item"><span className="swatch" style={{ background: 'rgba(180, 118, 42, 0.55)', border: '1px solid rgba(217, 152, 67, 0.8)' }} /> Planned window</span>
        <span className="legend-item"><span className="swatch" style={{ background: '#f8fafc', height: 3, alignSelf: 'center' }} /> Unplanned incident</span>
      </div>

      <div className="heatmap-container">
        {orderedCells.length === 0 ? (
          <div style={{ padding: 24, color: 'var(--muted)' }}>No cells match the current filter.</div>
        ) : (
          <canvas
            ref={canvasRef}
            width={width}
            height={rowLayout.totalHeight}
            style={{ display: 'block', cursor: 'pointer' }}
            onMouseMove={handleMouseMove}
            onMouseLeave={() => setHoverInfo(null)}
            onClick={handleClick}
          />
        )}
      </div>

      {hoverInfo && (
        <div className="tooltip" style={{ left: hoverInfo.x, top: hoverInfo.y }}>
          <div className="mono" style={{ fontWeight: 700, color: '#38bdf8' }}>
            {hoverInfo.cell.cellId} · {hoverInfo.cell.vendor} · {hoverInfo.cell.bandMhz} MHz
          </div>
          <div style={{ color: '#cbd5e1', marginTop: 3 }}>{hoverInfo.ist} ({hoverInfo.utc})</div>
          <div style={{ marginTop: 4, fontWeight: 600 }}>{hoverInfo.statusText}</div>
          {hoverInfo.mw && (
            <div style={{ color: '#fcd34d', fontSize: 11, marginTop: 3 }}>
              Planned Window: {hoverInfo.mw.ticket} ({hoverInfo.mw.activity})
            </div>
          )}
          {hoverInfo.inc && (
            <div style={{ color: hoverInfo.inc.planned ? '#7dd3fc' : '#fca5a5', fontSize: 11, marginTop: 2 }}>
              {hoverInfo.inc.id} ({hoverInfo.inc.planned ? 'Planned' : 'Unplanned'} · {hoverInfo.inc.durationMin} min)
            </div>
          )}
          <div style={{ color: 'var(--muted)', fontSize: 11, marginTop: 3 }}>
            48h Traffic: {hoverInfo.cell.trafficGB} GB · Mean PRB: {hoverInfo.cell.meanPrb ?? 'n/a'}%
          </div>
        </div>
      )}
    </div>
  );
}

import React, { useEffect, useMemo, useRef, useState } from 'react';

const STATUS_COLORS = {
  '0': '#334155', // missing row (grey)
  '1': '#15803d', // healthy (green)
  '2': '#ef4444', // down avail_sec=0 (red)
  '3': '#f59e0b', // sleeping cell window (amber)
  '4': '#1e293b', // decommissioned expected silence
};

const STATUS_LABELS = {
  '0': 'Missing row (not an outage)',
  '1': 'Available (healthy)',
  '2': 'Down (avail_sec = 0)',
  '3': 'Sleeping (avail > 0, 0 traffic)',
  '4': 'Decommissioned (expected silence)',
};

export default function HeatmapCanvas({ heatmap, onSelectCell }) {
  const canvasRef = useRef(null);
  const [filterMode, setFilterMode] = useState('all');
  const [vendorFilter, setVendorFilter] = useState('ALL');
  const [search, setSearch] = useState('');
  const [hoverInfo, setHoverInfo] = useState(null);

  const filteredCells = useMemo(() => {
    if (!heatmap?.cells) return [];
    const q = search.trim().toLowerCase();
    return heatmap.cells.filter((c) => {
      if (filterMode === 'incidents' && !c.hasIncident) return false;
      if (filterMode === 'unplanned' && !c.hasUnplannedIncident) return false;
      if (filterMode === 'sleeping' && !c.isSleeping) return false;
      if (filterMode === 'decommissioned' && c.status !== 'decommissioned') return false;
      if (vendorFilter !== 'ALL' && c.vendor !== vendorFilter) return false;
      if (q && !c.cellId.toLowerCase().includes(q) && !c.siteId.toLowerCase().includes(q) && !c.cluster.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [heatmap, filterMode, vendorFilter, search]);

  const cellHeight = filteredCells.length <= 40 ? 12 : filteredCells.length <= 120 ? 5 : 2;
  const labelWidth = 108;
  const slotWidth = 2;
  const totalSlots = heatmap?.totalSlots || 576;
  const width = labelWidth + totalSlots * slotWidth;
  const headerHeight = 24;
  const height = headerHeight + Math.max(1, filteredCells.length) * cellHeight;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || filteredCells.length === 0) return;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#070a10';
    ctx.fillRect(0, 0, width, height);

    // Time axis header (every 6 hours = 72 slots)
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, width, headerHeight);
    ctx.fillStyle = '#94a3b8';
    ctx.font = '11px ui-monospace, monospace';
    ctx.fillText('CELL ID', 8, 16);

    const t0Ms = Date.parse(heatmap.t0Iso);
    for (let s = 0; s < totalSlots; s += 72) {
      const x = labelWidth + s * slotWidth;
      const d = new Date(t0Ms + s * 300000);
      const label = d.toISOString().slice(5, 16).replace('T', ' ') + 'Z';
      ctx.fillStyle = '#334155';
      ctx.fillRect(x, 0, 1, height);
      ctx.fillStyle = '#cbd5e1';
      ctx.fillText(label, x + 4, 15);
    }

    // Draw rows
    for (let r = 0; r < filteredCells.length; r++) {
      const cell = filteredCells[r];
      const y = headerHeight + r * cellHeight;
      const tl = cell.timeline;

      if (cellHeight >= 5 || r % 8 === 0) {
        ctx.fillStyle = cell.isSleeping ? '#fbbf24' : cell.hasUnplannedIncident ? '#f87171' : '#94a3b8';
        ctx.font = cellHeight >= 10 ? '11px ui-monospace, monospace' : '9px ui-monospace, monospace';
        ctx.fillText(cell.cellId, 6, y + Math.min(cellHeight, 10));
      }

      for (let s = 0; s < tl.length; s++) {
        const ch = tl[s];
        ctx.fillStyle = STATUS_COLORS[ch] || '#334155';
        ctx.fillRect(labelWidth + s * slotWidth, y, slotWidth, Math.max(1, cellHeight - (cellHeight >= 5 ? 1 : 0)));
      }
    }
  }, [filteredCells, width, height, cellHeight, headerHeight, heatmap, totalSlots]);

  function handleMouseMove(e) {
    const canvas = canvasRef.current;
    if (!canvas || filteredCells.length === 0) return;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    if (y < headerHeight || x < labelWidth) {
      setHoverInfo(null);
      return;
    }
    const rowIdx = Math.floor((y - headerHeight) / cellHeight);
    const slotIdx = Math.floor((x - labelWidth) / slotWidth);
    if (rowIdx < 0 || rowIdx >= filteredCells.length || slotIdx < 0 || slotIdx >= totalSlots) {
      setHoverInfo(null);
      return;
    }
    const cell = filteredCells[rowIdx];
    const code = cell.timeline[slotIdx];
    const tsMs = Date.parse(heatmap.t0Iso) + slotIdx * 300000;
    const utc = new Date(tsMs).toISOString().slice(0, 16).replace('T', ' ') + 'Z';
    const ist = new Date(tsMs + 5.5 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' IST';
    setHoverInfo({
      x: e.clientX + 14,
      y: e.clientY + 14,
      cell,
      slotIdx,
      utc,
      ist,
      statusText: STATUS_LABELS[code] || 'Unknown',
      code,
    });
  }

  function handleClick(e) {
    const canvas = canvasRef.current;
    if (!canvas || filteredCells.length === 0) return;
    const rect = canvas.getBoundingClientRect();
    const y = e.clientY - rect.top;
    if (y < headerHeight) return;
    const rowIdx = Math.floor((y - headerHeight) / cellHeight);
    if (rowIdx >= 0 && rowIdx < filteredCells.length) {
      onSelectCell(filteredCells[rowIdx].cellId);
    }
  }

  return (
    <div className="panel">
      <div className="panel-header">
        <div>
          <h3 className="panel-title">Network Cell Availability & Anomaly Map ({filteredCells.length} / {heatmap?.cellCount || 480} cells × 576 intervals)</h3>
          <span style={{ fontSize: 12, color: 'var(--muted)' }}>
            Hover any 5-minute cell slot to inspect UTC/IST status; click any row to open full 48h Day 1 vs Day 2 telemetry.
          </span>
        </div>
        <div className="controls">
          <select className="select" value={filterMode} onChange={(e) => setFilterMode(e.target.value)}>
            <option value="all">All 480 Cells</option>
            <option value="unplanned">Unplanned Incident Sites</option>
            <option value="incidents">All Incident Sites</option>
            <option value="sleeping">Sleeping Suspects (6)</option>
            <option value="decommissioned">Decommissioned (6)</option>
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
        <span className="legend-item"><span className="swatch" style={{ background: STATUS_COLORS['2'] }} /> Down (avail_sec = 0)</span>
        <span className="legend-item"><span className="swatch" style={{ background: STATUS_COLORS['3'] }} /> Sleeping Cell Window</span>
        <span className="legend-item"><span className="swatch" style={{ background: STATUS_COLORS['0'] }} /> Missing Row (not down)</span>
        <span className="legend-item"><span className="swatch" style={{ background: STATUS_COLORS['4'] }} /> Decommissioned</span>
      </div>

      <div className="heatmap-container">
        {filteredCells.length === 0 ? (
          <div style={{ padding: 24, color: 'var(--muted)' }}>No cells match the current filter.</div>
        ) : (
          <canvas
            ref={canvasRef}
            width={width}
            height={height}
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
          <div style={{ color: 'var(--muted)', fontSize: 11, marginTop: 3 }}>
            48h Traffic: {hoverInfo.cell.trafficGB} GB · Mean PRB: {hoverInfo.cell.meanPrb ?? 'n/a'}%
          </div>
        </div>
      )}
    </div>
  );
}

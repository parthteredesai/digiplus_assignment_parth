import React, { useEffect, useState } from 'react';

export default function CellInspectorModal({ cellId, onClose, mode = 'changed' }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!cellId) return;
    setLoading(true);
    fetch(`/api/cells/${encodeURIComponent(cellId)}?mode=${mode}`)
      .then((r) => r.json())
      .then((d) => {
        setData(d);
        setLoading(false);
      })
      .catch(() => setLoading(false));
  }, [cellId, mode]);

  if (!cellId) return null;

  // Build SVG polylines for Day 1 (slots 0..287) vs Day 2 (slots 288..575)
  const chartW = 860;
  const chartH = 210;
  let d1Path = '';
  let d2Path = '';
  let maxVol = 1;

  if (data?.series) {
    for (const pt of data.series) {
      if (pt.volMB !== null && pt.volMB > maxVol) maxVol = pt.volMB;
    }
    const buildPath = (slice) =>
      slice
        .map((pt, idx) => {
          const x = (idx / 287) * chartW;
          const y = pt.volMB === null ? chartH : chartH - (pt.volMB / maxVol) * (chartH - 16);
          return `${idx === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
        })
        .join(' ');
    d1Path = buildPath(data.series.slice(0, 288));
    d2Path = buildPath(data.series.slice(288, 576));
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="panel-header">
          <div>
            <h3 className="panel-title mono">{cellId}</h3>
            {data?.meta && (
              <div style={{ fontSize: 13, color: 'var(--muted)', marginTop: 2 }}>
                Site {data.meta.site_id} · Cluster {data.meta.cluster} · Vendor {data.meta.vendor} · {data.meta.band_mhz} MHz · Status: {data.meta.status}
              </div>
            )}
          </div>
          <button className="btn" onClick={onClose}>Close</button>
        </div>

        {loading ? (
          <div style={{ padding: 24, color: 'var(--muted)' }}>Loading 48-hour telemetry...</div>
        ) : !data?.meta ? (
          <div style={{ padding: 24, color: 'var(--red)' }}>Failed to load cell data.</div>
        ) : (
          <>
            <div className="kpi-grid" style={{ marginTop: 8 }}>
              <div className="kpi-card">
                <div className="kpi-label">48h Traffic</div>
                <div className="kpi-value">{data.trafficGB} GB</div>
              </div>
              <div className="kpi-card">
                <div className="kpi-label">Mean PRB</div>
                <div className="kpi-value">{data.meanPrb ?? 'n/a'}%</div>
              </div>
              <div className="kpi-card">
                <div className="kpi-label">Counter Resets</div>
                <div className="kpi-value">{data.resets}</div>
              </div>
              <div className="kpi-card">
                <div className="kpi-label">Site Incidents</div>
                <div className="kpi-value">{data.siteIncidents.length}</div>
              </div>
            </div>

            {data.sleepingInfo && (
              <div className="alert-banner" style={{ marginTop: 14 }}>
                <div>
                  <strong>Sleeping Cell Suspect:</strong> {data.sleepingInfo.evidence}
                </div>
              </div>
            )}

            <div className="panel" style={{ marginTop: 14 }}>
              <div className="panel-header" style={{ marginBottom: 8 }}>
                <h4 className="panel-title">Day 1 vs Day 2 Traffic Overlay (MB per 5-min interval, UTC 00:00–23:55)</h4>
                <div className="legend" style={{ marginBottom: 0 }}>
                  <span className="legend-item"><span className="swatch" style={{ background: '#38bdf8' }} /> Day 1 (Dec 7)</span>
                  <span className="legend-item"><span className="swatch" style={{ background: '#f59e0b' }} /> Day 2 (Dec 8)</span>
                </div>
              </div>
              <svg viewBox={`0 0 ${chartW} ${chartH + 24}`} style={{ width: '100%', height: 230, background: '#070a10', borderRadius: 8 }}>
                <line x1="0" y1={chartH} x2={chartW} y2={chartH} stroke="#253149" />
                <path d={d1Path} fill="none" stroke="#38bdf8" strokeWidth="1.6" opacity="0.85" />
                <path d={d2Path} fill="none" stroke="#f59e0b" strokeWidth="1.8" />
                <text x="6" y="14" fill="#94a3b8" fontSize="11">Peak: {maxVol.toFixed(1)} MB / 5m</text>
                <text x="6" y={chartH + 16} fill="#94a3b8" fontSize="11">00:00 UTC</text>
                <text x={chartW / 2 - 24} y={chartH + 16} fill="#94a3b8" fontSize="11">12:00 UTC</text>
                <text x={chartW - 62} y={chartH + 16} fill="#94a3b8" fontSize="11">23:55 UTC</text>
              </svg>
            </div>

            {data.siteIncidents.length > 0 && (
              <div className="panel" style={{ marginTop: 14 }}>
                <h4 className="panel-title" style={{ marginBottom: 8 }}>Site Incidents on {data.meta.site_id}</h4>
                <table>
                  <thead>
                    <tr>
                      <th>ID</th>
                      <th>Type</th>
                      <th>Cells</th>
                      <th>Window (IST)</th>
                      <th>Duration</th>
                      <th>Ticket</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.siteIncidents.map((inc) => (
                      <tr key={inc.id}>
                        <td className="mono">{inc.id}</td>
                        <td>
                          <span className={`badge ${inc.planned ? 'badge-planned' : 'badge-unplanned'}`}>
                            {inc.planned ? 'Planned' : 'Unplanned'}
                          </span>
                        </td>
                        <td className="mono">{inc.cells.join(', ')}</td>
                        <td>{inc.startIst} → {inc.endIst}</td>
                        <td>{inc.durationMin} min</td>
                        <td className="mono">{inc.ticket || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

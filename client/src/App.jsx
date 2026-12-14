import React, { useEffect, useState } from 'react';
import HeatmapCanvas from './components/HeatmapCanvas.jsx';
import CellInspectorModal from './components/CellInspectorModal.jsx';

export default function App() {
  const [tab, setTab] = useState('incidents');
  const [summary, setSummary] = useState(null);
  const [incidentsData, setIncidentsData] = useState(null);
  const [sleepingData, setSleepingData] = useState(null);
  const [heatmapData, setHeatmapData] = useState(null);
  const [incidentType, setIncidentType] = useState('all');
  const [incidentQuery, setIncidentQuery] = useState('');
  const [selectedCell, setSelectedCell] = useState(null);
  const [benchmarking, setBenchmarking] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    Promise.all([
      fetch('/api/summary').then((r) => r.json()),
      fetch('/api/incidents').then((r) => r.json()),
      fetch('/api/sleeping-cells').then((r) => r.json()),
      fetch('/api/heatmap').then((r) => r.json()),
    ])
      .then(([sum, inc, slp, hm]) => {
        setSummary(sum);
        setIncidentsData(inc);
        setSleepingData(slp);
        setHeatmapData(hm);
      })
      .catch((err) => setError(err.message));
  }, []);

  async function runBenchmark() {
    setBenchmarking(true);
    try {
      const res = await fetch('/api/pipeline/benchmark', { method: 'POST' });
      const data = await res.json();
      setSummary((prev) => (prev ? { ...prev, benchmark: data.benchmark } : prev));
    } finally {
      setBenchmarking(false);
    }
  }

  const filteredIncidents = (incidentsData?.incidents || []).filter((inc) => {
    if (incidentType === 'unplanned' && inc.planned) return false;
    if (incidentType === 'planned' && !inc.planned) return false;
    const q = incidentQuery.trim().toLowerCase();
    if (
      q &&
      !inc.siteId.toLowerCase().includes(q) &&
      !inc.id.toLowerCase().includes(q) &&
      !inc.cells.some((c) => c.toLowerCase().includes(q)) &&
      !(inc.ticket || '').toLowerCase().includes(q)
    ) {
      return false;
    }
    return true;
  });

  if (error) {
    return (
      <div className="app">
        <div className="panel" style={{ color: 'var(--red)' }}>Failed to connect to NOC API: {error}</div>
      </div>
    );
  }

  if (!summary) {
    return (
      <div className="app">
        <div className="panel">Streaming 278,076 KPI rows across worker threads...</div>
      </div>
    );
  }

  const m = summary.metrics;

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="ref-badge">{summary.handover_ref}</span>
          <div className="title-block">
            <h1>Night Shift Handover Console</h1>
            <p>480 Cells · 160 Sites · 48h Window (2026-12-07 00:00Z – 2026-12-08 23:55Z)</p>
          </div>
        </div>
        <div className="top-actions">
          <span className="pill">
            <span className="dot-live" />
            {m.numWorkers} Workers · {m.rowsPerSec.toLocaleString()} rows/s ({m.elapsedMs} ms)
          </span>
          <button className="btn btn-primary" onClick={runBenchmark} disabled={benchmarking}>
            {benchmarking ? 'Benchmarking 1 vs 4 Workers...' : 'Benchmark 1 vs 4 Workers'}
          </button>
        </div>
      </header>

      <div className="kpi-grid">
        <div className="kpi-card">
          <div className="kpi-label">
            <span>Clean Readings</span>
            <span className="kpi-tag">A1 · R1</span>
          </div>
          <div className="kpi-value">{m.cleanReadings.toLocaleString()}</div>
          <div className="kpi-sub">
            {m.rawRowsStreamed.toLocaleString()} streamed · {m.duplicatesRemoved.toLocaleString()} duplicates dropped
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">
            <span>Total Traffic (48h)</span>
            <span className="kpi-tag">A2 · R3</span>
          </div>
          <div className="kpi-value">{summary.answers.A2} GB</div>
          <div className="kpi-sub">SI 10⁹ bytes/GB · {m.counterResets} counter restarts handled</div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">
            <span>Unplanned Incidents</span>
            <span className="kpi-tag">A3 · R4–R6</span>
          </div>
          <div className="kpi-value" style={{ color: '#fca5a5' }}>{m.unplannedIncidents}</div>
          <div className="kpi-sub">
            {m.totalSiteIncidents} site incidents ({m.plannedIncidents} planned) · {m.singleDownIntervalsIgnored} single-slot ignored
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">
            <span>Mean PRB Utilisation</span>
            <span className="kpi-tag">A4 · R7</span>
          </div>
          <div className="kpi-value">{summary.answers.A4}%</div>
          <div className="kpi-sub">
            {m.prbValidReadings.toLocaleString()} valid · {m.prbEmptyReadings.toLocaleString()} empty excluded
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">
            <span>Sleeping Suspects</span>
            <span className="kpi-tag">A5</span>
          </div>
          <div className="kpi-value" style={{ color: '#fcd34d' }}>{sleepingData?.count || 0}</div>
          <div className="kpi-sub">Available (300s) with 0 traffic during active Day-1 hours</div>
        </div>
      </div>

      <div className="alert-banner">
        <div>
          <strong>Data Dictionary Discrepancy Detected:</strong> {summary.dataDictionaryAnomaly.issue}
        </div>
        {summary.benchmark && (
          <div className="mono" style={{ fontSize: 12 }}>
            1W: {summary.benchmark.workers1.rowsPerSec.toLocaleString()} rows/s ({summary.benchmark.workers1.elapsedMs}ms) · 4W:{' '}
            {summary.benchmark.workers4.rowsPerSec.toLocaleString()} rows/s ({summary.benchmark.workers4.elapsedMs}ms) · {summary.benchmark.speedup}x
          </div>
        )}
      </div>

      <nav className="tabs">
        <button className={`tab ${tab === 'incidents' ? 'active' : ''}`} onClick={() => setTab('incidents')}>
          Incidents ({m.totalSiteIncidents})
        </button>
        <button className={`tab ${tab === 'heatmap' ? 'active' : ''}`} onClick={() => setTab('heatmap')}>
          480-Cell Network Map (48h)
        </button>
        <button className={`tab ${tab === 'sleeping' ? 'active' : ''}`} onClick={() => setTab('sleeping')}>
          Sleeping Cells & Evidence ({sleepingData?.count || 0})
        </button>
      </nav>

      {tab === 'incidents' && (
        <div className="section two-col">
          <div className="panel">
            <div className="panel-header">
              <h3 className="panel-title">Site Incidents (Merged Overlapping Cells, ≥ 2 Down Intervals)</h3>
              <div className="controls">
                <select className="select" value={incidentType} onChange={(e) => setIncidentType(e.target.value)}>
                  <option value="all">All ({m.totalSiteIncidents})</option>
                  <option value="unplanned">Unplanned ({m.unplannedIncidents})</option>
                  <option value="planned">Planned ({m.plannedIncidents})</option>
                </select>
                <input
                  className="input"
                  placeholder="Filter site, cell, ticket..."
                  value={incidentQuery}
                  onChange={(e) => setIncidentQuery(e.target.value)}
                />
              </div>
            </div>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>ID</th>
                    <th>Status</th>
                    <th>Site</th>
                    <th>Affected Cells</th>
                    <th>Window (IST)</th>
                    <th>Duration</th>
                    <th>Ticket / Activity</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredIncidents.map((inc) => (
                    <tr key={inc.id}>
                      <td className="mono">{inc.id}</td>
                      <td>
                        <span className={`badge ${inc.planned ? 'badge-planned' : 'badge-unplanned'}`}>
                          {inc.planned ? 'Planned' : 'Unplanned'}
                        </span>
                      </td>
                      <td className="mono">{inc.siteId}</td>
                      <td>
                        {inc.cells.map((cid, idx) => (
                          <React.Fragment key={cid}>
                            {idx > 0 && ', '}
                            <button className="link-btn" onClick={() => setSelectedCell(cid)}>{cid}</button>
                          </React.Fragment>
                        ))}
                      </td>
                      <td>
                        <div>{inc.startIst}</div>
                        <div style={{ fontSize: 11, color: 'var(--muted)' }}>to {inc.endIst}</div>
                      </td>
                      <td>{inc.durationMin} min</td>
                      <td>
                        {inc.ticket ? (
                          <div>
                            <span className="mono">{inc.ticket}</span>
                            <div style={{ fontSize: 11, color: 'var(--muted)' }}>{inc.activity}</div>
                          </div>
                        ) : (
                          <span style={{ color: 'var(--muted)' }}>No maintenance window</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            <div className="panel">
              <h3 className="panel-title" style={{ marginBottom: 10 }}>Vendor Breakdown (Normalized)</h3>
              <table>
                <thead>
                  <tr>
                    <th>Vendor</th>
                    <th>Rows</th>
                    <th>Traffic</th>
                    <th>Mean PRB</th>
                    <th>Resets</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.vendorBreakdown.map((v) => (
                    <tr key={v.vendor}>
                      <td><span className="badge badge-vendor">{v.vendor}</span></td>
                      <td>{v.cleanReadings.toLocaleString()}</td>
                      <td>{v.trafficGB.toLocaleString()} GB</td>
                      <td>{v.meanPrbPct}%</td>
                      <td>{v.counterResets}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="panel">
              <h3 className="panel-title" style={{ marginBottom: 10 }}>Sleeping Cell Suspects (A5)</h3>
              <p style={{ fontSize: 12, color: 'var(--muted)', marginTop: 0 }}>
                Click any cell to inspect Day 1 vs Day 2 traffic curves.
              </p>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {(sleepingData?.suspects || []).map((s) => (
                  <div
                    key={s.cellId}
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      padding: '8px 10px',
                      background: 'var(--panel-2)',
                      borderRadius: 8,
                    }}
                  >
                    <div>
                      <button className="link-btn" style={{ fontSize: 13, fontWeight: 700 }} onClick={() => setSelectedCell(s.cellId)}>
                        {s.cellId}
                      </button>
                      <div style={{ fontSize: 11, color: 'var(--muted)' }}>
                        {s.startIst} → {s.endIst} ({s.durationMin}m)
                      </div>
                    </div>
                    <span className="badge badge-sleeping">{s.d1SameWindowTrafficGB} GB → 0 GB</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {tab === 'heatmap' && (
        <div className="section">
          <HeatmapCanvas heatmap={heatmapData} onSelectCell={setSelectedCell} />
        </div>
      )}

      {tab === 'sleeping' && (
        <div className="section">
          <div className="panel" style={{ marginBottom: 16 }}>
            <h3 className="panel-title" style={{ marginBottom: 6 }}>Sleeping Cell Detection Methodology</h3>
            <p style={{ margin: 0, fontSize: 13, color: 'var(--muted)' }}>{sleepingData?.detectionMethod}</p>
          </div>

          <div className="suspect-grid">
            {(sleepingData?.suspects || []).map((s) => (
              <div className="suspect-card" key={s.cellId}>
                <div className="panel-header" style={{ marginBottom: 8 }}>
                  <div>
                    <button className="link-btn" style={{ fontSize: 16, fontWeight: 700 }} onClick={() => setSelectedCell(s.cellId)}>
                      {s.cellId}
                    </button>
                    <span style={{ marginLeft: 8 }} className="badge badge-vendor">{s.vendor}</span>
                    <span style={{ marginLeft: 6 }} className="badge badge-sleeping">{s.cluster} · {s.bandMhz} MHz</span>
                  </div>
                  <button className="btn" onClick={() => setSelectedCell(s.cellId)}>Inspect 48h Chart</button>
                </div>
                <div style={{ fontSize: 13, marginBottom: 10 }}>{s.evidence}</div>
                <table>
                  <tbody>
                    <tr>
                      <td style={{ color: 'var(--muted)' }}>Sleep Window (IST)</td>
                      <td className="mono">{s.startIst} → {s.endIst} ({s.durationMin} min)</td>
                    </tr>
                    <tr>
                      <td style={{ color: 'var(--muted)' }}>Day 1 Same-Time Traffic</td>
                      <td className="mono">{s.d1SameWindowTrafficGB} GB (avg RRC {s.d1AvgRrcDuringWindow})</td>
                    </tr>
                    <tr>
                      <td style={{ color: 'var(--muted)' }}>Day 2 Window Traffic</td>
                      <td className="mono" style={{ color: '#fcd34d' }}>0 MB (avg RRC 0, avail_sec = 300)</td>
                    </tr>
                    <tr>
                      <td style={{ color: 'var(--muted)' }}>PRB Shift (Day 1 → Day 2)</td>
                      <td className="mono">{s.d1AvgPrbDuringWindow}% → {s.d2AvgPrbDuringWindow}%</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            ))}
          </div>

          <div className="panel" style={{ marginTop: 16 }}>
            <h3 className="panel-title" style={{ marginBottom: 8 }}>False Positives Excluded (Naturally Quiet Night Cells)</h3>
            <table>
              <thead>
                <tr>
                  <th>Cell ID</th>
                  <th>Vendor</th>
                  <th>Cluster</th>
                  <th>Matched Quiet Night Intervals (Day 1 & Day 2)</th>
                  <th>Reason Excluded</th>
                </tr>
              </thead>
              <tbody>
                {(sleepingData?.naturallyQuietBaseline || []).map((b) => (
                  <tr key={b.cellId}>
                    <td><button className="link-btn" onClick={() => setSelectedCell(b.cellId)}>{b.cellId}</button></td>
                    <td className="mono">{b.vendor}</td>
                    <td className="mono">{b.cluster}</td>
                    <td className="mono">{b.matchedZeroNightIntervalsBothDays}</td>
                    <td style={{ color: 'var(--muted)' }}>{b.note}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <CellInspectorModal cellId={selectedCell} onClose={() => setSelectedCell(null)} />
    </div>
  );
}

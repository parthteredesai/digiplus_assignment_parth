const assert = require('assert');
const { createApp, ensurePipelineReady } = require('./index');

async function main() {
  await ensurePipelineReady(4);
  const app = createApp();
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const endpoints = [
      '/api/health',
      '/api/summary?mode=baseline',
      '/api/summary?mode=changed',
      '/api/incidents?mode=baseline',
      '/api/incidents?mode=changed',
      '/api/sleeping-cells',
      '/api/heatmap',
      '/api/cells/MH1685-1',
      '/api/cells/MH4672-1?mode=changed',
    ];

    const results = {};
    for (const ep of endpoints) {
      const res = await fetch(base + ep);
      assert.strictEqual(res.status, 200, `${ep} should return 200`);
      const json = await res.json();
      assert.strictEqual(json.handover_ref, 'NOC-4491', `${ep} missing handover_ref NOC-4491`);
      results[ep] = json;
    }

    // Check 404 also includes handover_ref
    const res404 = await fetch(base + '/api/cells/DOES-NOT-EXIST');
    assert.strictEqual(res404.status, 404);
    const json404 = await res404.json();
    assert.strictEqual(json404.handover_ref, 'NOC-4491');

    // Check baseline answers A1-A5
    const baseSum = results['/api/summary?mode=baseline'];
    assert.strictEqual(baseSum.answers.A1, 272624);
    assert.strictEqual(baseSum.answers.A2, '67279.38');
    assert.strictEqual(baseSum.answers.A3, 16);
    assert.strictEqual(baseSum.answers.A4, '42.10');
    assert.strictEqual(baseSum.answers.A5, 'MH1117-2,MH1685-1,MH2744-1,MH3582-2,MH6088-3,MH7871-2');

    // Check changed answers A6-A7 and incremental patch stats
    const chgSum = results['/api/summary?mode=changed'];
    assert.strictEqual(chgSum.answers.A6, '67282.61');
    assert.strictEqual(chgSum.answers.A7, 14);
    assert.strictEqual(chgSum.metrics.cleanReadings, 272693);
    assert.strictEqual(chgSum.changeRequestStats.kpi5minReread, false);
    assert.strictEqual(chgSum.changeRequestStats.lateRowsStreamed, 98);
    assert.strictEqual(chgSum.changeRequestStats.gapFilled, 69);
    assert.strictEqual(chgSum.changeRequestStats.replaced, 29);

    // Verify MH4672 incident appears after kpi_late.csv
    const chgInc = results['/api/incidents?mode=changed'];
    assert.strictEqual(chgInc.total, 21);
    assert.strictEqual(chgInc.unplanned, 14);
    assert.ok(chgInc.incidents.some((i) => i.siteId === 'MH4672'), 'MH4672 incident missing after change');

    // Check HTML served
    const htmlRes = await fetch(base + '/');
    assert.strictEqual(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('NOC-4491'), 'Built index.html should include NOC-4491');

    // Check benchmark endpoint
    const benchRes = await fetch(base + '/api/pipeline/benchmark', { method: 'POST' });
    assert.strictEqual(benchRes.status, 200);
    const benchJson = await benchRes.json();
    assert.strictEqual(benchJson.handover_ref, 'NOC-4491');
    assert.strictEqual(benchJson.benchmark.deterministicMatch, true);

    // Check incremental change-request apply endpoint
    const applyRes = await fetch(base + '/api/change-request/apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ minDownIntervals: 3 }),
    });
    assert.strictEqual(applyRes.status, 200);
    const applyJson = await applyRes.json();
    assert.strictEqual(applyJson.handover_ref, 'NOC-4491');
    assert.strictEqual(applyJson.changeRequestStats.kpi5minReread, false);
    assert.strictEqual(applyJson.answers.A6, '67282.61');
    assert.strictEqual(applyJson.answers.A7, 14);

    console.log('ALL API, CHANGE-REQUEST & UI VERIFICATION CHECKS PASSED!');
    console.log({
      baselineAnswers: baseSum.answers,
      changedAnswers: chgSum.answers,
      changeRequestStats: applyJson.changeRequestStats,
      benchmark: benchJson.benchmark,
    });
  } finally {
    server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

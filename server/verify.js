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
      '/api/summary',
      '/api/incidents',
      '/api/sleeping-cells',
      '/api/heatmap',
      '/api/cells/MH1685-1',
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

    // Check answers
    const sum = results['/api/summary'];
    assert.strictEqual(sum.answers.A1, 272624);
    assert.strictEqual(sum.answers.A2, '67279.38');
    assert.strictEqual(sum.answers.A3, 16);
    assert.strictEqual(sum.answers.A4, '42.10');
    assert.strictEqual(sum.answers.A5, 'MH1117-2,MH1685-1,MH2744-1,MH3582-2,MH6088-3,MH7871-2');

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

    console.log('ALL API & UI VERIFICATION CHECKS PASSED!');
    console.log({
      answers: sum.answers,
      heatmapCells: results['/api/heatmap'].cellCount,
      incidentsTotal: results['/api/incidents'].total,
      sleepingCount: results['/api/sleeping-cells'].count,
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

const path = require('path');
const { runStreamingPipeline } = require('./pipeline/streamPipeline');

async function main() {
  const dataDir = path.resolve(__dirname, '..', 'data');
  console.log('Running streaming pipeline benchmark (1 worker vs 4 workers)...\n');

  const r1 = await runStreamingPipeline({ dataDir, numWorkers: 1 });
  const r4 = await runStreamingPipeline({ dataDir, numWorkers: 4 });

  console.log('--- 1 Worker ---');
  console.log({
    elapsedMs: r1.metrics.elapsedMs,
    rowsPerSec: r1.metrics.rowsPerSec,
    cleanReadings: r1.metrics.cleanReadings,
    lateDropped: r1.metrics.lateDropped,
    answers: r1.answers,
  });

  console.log('\n--- 4 Workers ---');
  console.log({
    elapsedMs: r4.metrics.elapsedMs,
    rowsPerSec: r4.metrics.rowsPerSec,
    cleanReadings: r4.metrics.cleanReadings,
    lateDropped: r4.metrics.lateDropped,
    answers: r4.answers,
  });

  const match = JSON.stringify(r1.answers) === JSON.stringify(r4.answers);
  console.log('\nDeterministic match (1 vs 4 workers):', match);
  if (!match) {
    console.error('MISMATCH between 1 and 4 workers!');
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

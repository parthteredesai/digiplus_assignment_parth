const path = require('path');
const { runStreamingPipeline } = require('./pipeline/streamPipeline');

async function main() {
  const numWorkers = Number(process.argv[2] || 4);
  const dataDir = path.resolve(__dirname, '..', 'data');
  const result = await runStreamingPipeline({ dataDir, numWorkers });
  console.log(JSON.stringify({
    handover_ref: 'NOC-4491',
    metrics: result.metrics,
    answers: result.answers,
    vendorBreakdown: result.vendorBreakdown,
    sleepingCells: result.sleepingCells,
  }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

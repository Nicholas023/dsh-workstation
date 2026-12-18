/** Generate the local Part 3.5 batch report and one archive snapshot. */
import { ResearchPart35Service } from '../src/host/research-part35-service.ts'
const DATA_DIR = process.env['DSH_RESEARCH_DATA_DIR'] ?? 'D:\\dsh-workstation\\data\\workstation'
const service = new ResearchPart35Service({ dataDir: DATA_DIR })
try {
  const board = service.board()
  const batch = board.batch
  if (batch === undefined) throw new Error('no part35 batch')
  const report = await service.report(batch.id, 'batch')
  const archive = await service.archive(batch.id)
  console.log(JSON.stringify({ report: { id: report.id, path: report.path, sha256: report.sha256, summaryStatus: report.summaryStatus }, archive }, null, 2))
} finally { service.close() }

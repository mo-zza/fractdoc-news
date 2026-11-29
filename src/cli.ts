// 엔트리: `node src/cli.ts` (Node 24 네이티브 TS). 의존성 없음.
import { fileURLToPath } from 'node:url'
import { runAll } from './run.ts'
import { fileStore } from './store.ts'

const root = fileURLToPath(new URL('..', import.meta.url))
const t0 = Date.now()
const { feed, feedChanged, requests, results } = await runAll(fileStore(root))

const count = (o: string) => results.filter((r) => r.outcome === o).length
const failed = results.filter((r) => r.outcome === 'failed')
console.log(
  `requests=${requests} updated=${count('updated')} unchanged=${count('unchanged')} failed=${failed.length} ` +
    `feed=${feedChanged ? 'written' : 'unchanged'} elapsed=${Math.round((Date.now() - t0) / 1000)}s`,
)
console.log(
  `news=${feed.news.items.length} issues=${feed.issues.items.length} releases=${feed.releases.items.length}` +
    (feed.releases.status ? ` (releases ${feed.releases.status})` : ''),
)
for (const f of failed) console.log(`  failed ${f.id}: ${f.err}`)

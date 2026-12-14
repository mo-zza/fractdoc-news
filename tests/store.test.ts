import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runAll } from '../src/run.ts'
import { fileStore } from '../src/store.ts'
import { FIXTURE_ROUTES, fakeFetch, fx } from './helpers.ts'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fractdoc-news-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('파일 상태 저장소', () => {
  it('소스·robots·피드를 약속한 경로에 쓰고 되읽는다', async () => {
    const s = fileStore(dir)
    expect(await s.readSource('rss-59')).toBeUndefined()
    await s.writeSource('rss-59', { rows: [], raw: 3, okAt: '2026-12-09T00:00:00.000Z' })
    expect(await s.readSource('rss-59')).toEqual({ rows: [], raw: 3, okAt: '2026-12-09T00:00:00.000Z' })
    expect(existsSync(join(dir, 'state', 'sources', 'rss-59.json'))).toBe(true)

    await s.writeRobots('a.example', { at: 'x', disallow: ['/a'] })
    await s.writeRobots('b.example', { at: 'y', disallow: [] })
    expect(await s.readRobots('a.example')).toEqual({ at: 'x', disallow: ['/a'] })
    expect(await s.readRobots('b.example')).toEqual({ at: 'y', disallow: [] })
    expect(existsSync(join(dir, 'state', 'robots.json'))).toBe(true)
  })

  it('깨진 JSON은 없는 것으로 취급한다', async () => {
    const s = fileStore(dir)
    await s.writeSource('x', { rows: [], raw: 0 })
    await writeFile(join(dir, 'state', 'sources', 'x.json'), '{oops')
    expect(await s.readSource('x')).toBeUndefined()
  })

  it('피드를 쓰면 public/.nojekyll도 만든다', async () => {
    const s = fileStore(dir)
    expect(await s.readFeed()).toBeUndefined()
    await s.writeFeed('{"v":1}\n')
    expect(await s.readFeed()).toBe('{"v":1}\n')
    expect(existsSync(join(dir, 'public', '.nojekyll'))).toBe(true)
  })

  it('아카이브는 public/archive/<name>.txt (콜론은 하이픈)', async () => {
    const s = fileStore(dir)
    expect(await s.readArchive('2026-12:w1')).toBeUndefined()
    await s.writeArchive('2026-12:w1', 'x')
    await s.writeArchive('index', '{}')
    expect(await s.readArchive('2026-12:w1')).toBe('x')
    expect(existsSync(join(dir, 'public', 'archive', '2026-12-w1.txt'))).toBe(true)
    expect(existsSync(join(dir, 'public', 'archive', 'index.txt'))).toBe(true)
  })

  it('실제 파일 위에서 전체 수집 → 두 번째 실행은 아무 파일도 바꾸지 않는다', async () => {
    const T0 = Date.parse('2026-12-09T05:10:00Z')
    const fetchFn = () =>
      fakeFetch((u) => (FIXTURE_ROUTES[u] ? { body: fx(FIXTURE_ROUTES[u]) } : undefined))
    const opts = { sleep: async () => {} }
    const r1 = await runAll(fileStore(dir), { ...opts, now: T0, fetchFn: fetchFn() })
    expect(r1.feedChanged).toBe(true)
    expect(readdirSync(join(dir, 'state', 'sources')).sort()).toHaveLength(20)

    const snap = () =>
      [
        ...readdirSync(join(dir, 'state', 'sources')).map((f) =>
          readFileSync(join(dir, 'state', 'sources', f), 'utf8'),
        ),
        readFileSync(join(dir, 'state', 'robots.json'), 'utf8'),
        readFileSync(join(dir, 'public', 'feed.json'), 'utf8'),
      ].join('\n')
    const before = snap()
    const r2 = await runAll(fileStore(dir), { ...opts, now: T0 + 30 * 60_000, fetchFn: fetchFn() })
    expect(r2.feedChanged).toBe(false)
    expect(r2.requests).toBe(20)
    expect(snap()).toBe(before)
  })
})

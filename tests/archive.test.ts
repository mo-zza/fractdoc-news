import { describe, expect, it, vi } from 'vitest'
import { archiveFeed, chunkOf, decodeChunk, encodeChunk, joinMonth, mergeChunk } from '../src/archive.ts'
import { runAll } from '../src/run.ts'
import type { ArchiveIndex, Chunk, MonthIds, NewsFeed, NewsItem } from '../src/types.ts'
import { FIXTURE_ROUTES, fakeFetch, fx, memoryStore } from './helpers.ts'

const item = (id: string, publishedAt: string, o: Partial<NewsItem> = {}): NewsItem => ({
  source: 'forum',
  id,
  title: `t${id}`,
  url: `https://forum.example/${id}`,
  publishedAt,
  kind: 'news',
  views: 10,
  score: 1.5,
  sticky: false,
  ...o,
})
const empty = (): Chunk => ({ news: [], issues: [], releases: [] })
const sec = (items: NewsItem[] = []) => ({ items, sources: 1, failing: 0, oldestOkAt: null })
const feedOf = (...items: NewsItem[]): NewsFeed => ({
  v: 1,
  generatedAt: '2026-12-09T00:00:00.000Z',
  news: sec(items.filter((i) => i.kind === 'news')),
  issues: sec(items.filter((i) => i.kind === 'issue')),
  releases: sec(items.filter((i) => i.kind === 'release')),
})
const ids = (s: ReturnType<typeof memoryStore>, m: string) => JSON.parse(s.archive.get(`${m}:ids`) ?? '{}') as MonthIds
const index = (s: ReturnType<typeof memoryStore>) => JSON.parse(s.archive.get('index') ?? '{}') as ArchiveIndex

describe('chunkOf', () => {
  it('UTC 일 1–7 → 1, 8 → 2, 28 → 4, 29·31 → 5', () => {
    const d = (n: number) => `2026-12-${String(n).padStart(2, '0')}T00:00:00.000Z`
    expect([1, 7, 8, 14, 15, 21, 22, 28, 29, 31].map((n) => chunkOf(d(n)))).toEqual([1, 1, 2, 2, 3, 3, 4, 4, 5, 5])
  })

  it('월 경계: 11-30T23:59:59Z는 2026-11 w5, 12-01T00:00Z는 2026-12 w1', async () => {
    const s = memoryStore()
    await archiveFeed(s, feedOf(item('a', '2026-11-30T23:59:59.000Z'), item('b', '2026-12-01T00:00:00.000Z')))
    expect([...s.archive.keys()].sort()).toEqual(['2026-11:ids', '2026-11:w5', '2026-12:ids', '2026-12:w1', 'index', 'months'])
    expect(index(s).months).toEqual(['2026-12', '2026-11'])
  })
})

describe('encode/decode', () => {
  it('3줄 왕복. 제목의 개행 문자도 3줄을 유지한다', () => {
    const c = mergeChunk(empty(), [item('1', '2026-12-01T00:00:00Z', { title: 'a\nb', kind: 'issue' })])
    const text = encodeChunk(c)
    expect(text.split('\n')).toHaveLength(3)
    expect(decodeChunk(text)).toEqual(c)
    expect(decodeChunk(text).issues[0]?.title).toBe('a\nb')
  })

  it('없음·불량 → 빈 chunk', () => {
    for (const bad of [undefined, '', 'x', '[]\n[]', '[]\n[]\n{', '1\n[]\n[]']) expect(decodeChunk(bad)).toEqual(empty())
  })
})

describe('mergeChunk', () => {
  it('kind별 분리·최신순, views·score·sticky 제거', () => {
    const c = mergeChunk(empty(), [
      item('1', '2026-12-01T00:00:00Z'),
      item('2', '2026-12-03T00:00:00Z'),
      item('3', '2026-12-02T00:00:00Z', { kind: 'issue' }),
      item('4', '2026-12-02T00:00:00Z', { kind: 'release', product: 'AM4', channel: 'stable' }),
    ])
    expect(c.news.map((i) => i.id)).toEqual(['2', '1'])
    expect(c.issues.map((i) => i.id)).toEqual(['3'])
    expect(c.releases.map((i) => i.id)).toEqual(['4'])
    expect(JSON.stringify(c)).not.toMatch(/views|score|sticky/)
  })

  it('같은 id는 갱신하고 publishedAt은 기존을 유지한다', () => {
    const a = mergeChunk(empty(), [item('1', '2026-12-03T00:00:00Z', { replies: 1 })])
    const b = mergeChunk(a, [item('1', '2026-12-05T00:00:00Z', { replies: 9, lastReplyAt: '2026-12-05T00:00:00Z' })])
    expect(b.news).toHaveLength(1)
    expect(b.news[0]).toMatchObject({ replies: 9, lastReplyAt: '2026-12-05T00:00:00Z', publishedAt: '2026-12-03T00:00:00Z' })
  })

  it('tr: 새 값이 없으면 유지, 있으면 교체', () => {
    const a = mergeChunk(empty(), [item('1', '2026-12-03T00:00:00Z', { tr: { ko: '가' } })])
    const kept = mergeChunk(a, [item('1', '2026-12-03T00:00:00Z', { tr: undefined })])
    expect(kept.news[0]?.tr).toEqual({ ko: '가' })
    const swapped = mergeChunk(kept, [item('1', '2026-12-03T00:00:00Z', { tr: { ko: '나', ja: 'の' } })])
    expect(swapped.news[0]?.tr).toEqual({ ko: '나', ja: 'の' })
  })

  it('downloadUrl: undefined가 기존 값을 지우지 않는다', () => {
    const a = mergeChunk(empty(), [item('1', '2026-12-03T00:00:00Z', { kind: 'release', downloadUrl: 'https://x/d' })])
    const b = mergeChunk(a, [item('1', '2026-12-03T00:00:00Z', { kind: 'release', downloadUrl: undefined })])
    expect(b.releases[0]?.downloadUrl).toBe('https://x/d')
  })

  it('news → issue 승격은 섹션을 옮기고, release는 issue로 다시 와도 남고 product·channel을 유지한다', () => {
    const a = mergeChunk(empty(), [item('1', '2026-12-03T00:00:00Z'), item('2', '2026-12-03T00:00:00Z', { kind: 'release', product: 'FM9', channel: 'beta' })])
    const b = mergeChunk(a, [item('1', '2026-12-03T00:00:00Z', { kind: 'issue' }), item('2', '2026-12-03T00:00:00Z', { kind: 'issue' })])
    expect(b.news).toEqual([])
    expect(b.issues.map((i) => i.id)).toEqual(['1'])
    expect(b.releases[0]).toMatchObject({ id: '2', kind: 'release', product: 'FM9', channel: 'beta' })
  })
})

describe('joinMonth', () => {
  const w = (id: string, d: string) => encodeChunk(mergeChunk(empty(), [item(id, `2026-12-${d}T00:00:00Z`)]))

  it('w5 → w1 순(최신순)으로 이어 붙이고, 빈·없는 chunk는 건너뛰며, 결과는 계약 모양 JSON이다', () => {
    const out = joinMonth('2026-12', [w('1', '01'), w('2', '09'), undefined, encodeChunk(empty()), w('5', '30')])
    expect(out).not.toBeNull()
    const doc = JSON.parse(out as string)
    expect(Object.keys(doc)).toEqual(['v', 'month', 'news', 'issues', 'releases'])
    expect(doc).toMatchObject({ v: 1, month: '2026-12', issues: [], releases: [] })
    expect(doc.news.map((i: NewsItem) => i.id)).toEqual(['5', '2', '1'])
  })

  it('불량 chunk(3줄 아님·대괄호 아님)는 무시하고 유효 JSON을 돌려준다', () => {
    for (const bad of [['abc'], ['[1]\n[2]\n[3]\n[4]'], [w('1', '01'), 'garbage']]) {
      const doc = JSON.parse(joinMonth('2026-12', bad) as string)
      expect(doc.month).toBe('2026-12')
      expect(doc.news.length).toBe(bad.length === 2 ? 1 : 0)
    }
  })

  it('5개 모두 undefined → null. 빈 chunk만 있으면 빈 월 문서', () => {
    expect(joinMonth('2026-12', [undefined, undefined, undefined, undefined, undefined])).toBeNull()
    expect(JSON.parse(joinMonth('2026-12', [encodeChunk(empty())]) as string).news).toEqual([])
  })
})

describe('archiveFeed', () => {
  it('chunk 이동: 12-03 항목이 publishedAt 12-16으로 재등장해도 w1 유지·중복 없음', async () => {
    const s = memoryStore()
    await archiveFeed(s, feedOf(item('9', '2026-12-03T00:00:00.000Z')))
    await archiveFeed(s, feedOf(item('9', '2026-12-16T00:00:00.000Z', { replies: 4 })))
    const w1 = decodeChunk(s.archive.get('2026-12:w1'))
    expect(w1.news).toHaveLength(1)
    expect(w1.news[0]).toMatchObject({ publishedAt: '2026-12-03T00:00:00.000Z', replies: 4 })
    expect(s.archive.has('2026-12:w3')).toBe(false)
    expect(ids(s, '2026-12')['9']).toEqual([1, 'news'])
    const doc = JSON.parse(joinMonth('2026-12', [1, 2, 3, 4, 5].map((n) => s.archive.get(`2026-12:w${n}`))) as string)
    expect(doc.news.map((i: NewsItem) => i.id)).toEqual(['9'])
  })

  it('kind 승격 시 ids 섹션이 바뀐다', async () => {
    const s = memoryStore()
    await archiveFeed(s, feedOf(item('1', '2026-12-03T00:00:00Z')))
    await archiveFeed(s, feedOf(item('1', '2026-12-03T00:00:00Z', { kind: 'issue' })))
    expect(ids(s, '2026-12')['1']).toEqual([1, 'issues'])
  })

  it('index: counts = ids 집계, 다른 달 counts 보존, months 내림차순', async () => {
    const s = memoryStore()
    const old = { news: 3, issues: 1, releases: 2 }
    s.archive.set('index', JSON.stringify({ v: 1, months: ['2026-10'], counts: { '2026-10': old } }))
    await archiveFeed(
      s,
      feedOf(item('1', '2026-12-03T00:00:00Z'), item('2', '2026-12-20T00:00:00Z'), item('3', '2026-12-04T00:00:00Z', { kind: 'issue' }), item('4', '2026-11-02T00:00:00Z', { kind: 'release' })),
    )
    expect(index(s)).toEqual({
      v: 1,
      months: ['2026-12', '2026-11', '2026-10'],
      counts: { '2026-12': { news: 2, issues: 1, releases: 0 }, '2026-11': { news: 0, issues: 0, releases: 1 }, '2026-10': old },
    })
  })

  it('멱등: 같은 피드 2회 → 두 번째 쓰기 0 (views만 달라도). 깨진 chunk는 빈 chunk로 보고 다시 쓴다', async () => {
    const s = memoryStore()
    const f = feedOf(item('1', '2026-12-03T00:00:00Z'), item('2', '2026-12-10T00:00:00Z', { kind: 'issue' }))
    expect((await archiveFeed(s, f)).length).toBeGreaterThan(0)
    const w = s.writes
    expect(await archiveFeed(s, feedOf(item('1', '2026-12-03T00:00:00Z', { views: 99 }), item('2', '2026-12-10T00:00:00Z', { kind: 'issue', score: 7 })))).toEqual([])
    expect(s.writes).toBe(w)
    s.archive.set('2026-12:w1', 'broken')
    expect(await archiveFeed(s, f)).toEqual(['2026-12:w1'])
    expect(decodeChunk(s.archive.get('2026-12:w1')).news.map((i) => i.id)).toEqual(['1'])
  })

  it('피드 publishedAt이 다른 달로 이동해도 최초 월에만 기록된다', async () => {
    const s = memoryStore()
    await archiveFeed(s, feedOf(item('forum:1', '2026-01-31T10:00:00Z')))
    await archiveFeed(s, feedOf(item('forum:1', '2026-02-02T10:00:00Z')))
    expect(Object.keys(ids(s, '2026-01'))).toEqual(['forum:1'])
    expect(s.archive.has('2026-02:ids')).toBe(false)
    const c = index(s).counts
    expect(Object.values(c).reduce((n, x) => n + x.news, 0)).toBe(1)
  })

  it('months 맵이 깨졌으면 {}로 폴백, 형식 틀린 월은 맵에 넣지 않는다', async () => {
    const s = memoryStore()
    s.archive.set('months', '[1]')
    await archiveFeed(s, feedOf(item('1', '2026-01-05T00:00:00Z'), item('2', 'garbage')))
    expect(JSON.parse(s.archive.get('months') ?? '')).toEqual({ '1': '2026-01' })
  })

  it('형식이 틀린 publishedAt은 건너뛴다', async () => {
    const s = memoryStore()
    expect(await archiveFeed(s, feedOf(item('1', 'garbage')))).toEqual([])
  })
})

describe('runAll 통합', () => {
  it('피드의 모든 id가 해당 월 joinMonth 결과에 있다', async () => {
    const store = memoryStore()
    store.robots.set('forum.fractalaudio.com', { at: '2026-12-09T05:09:00.000Z', disallow: [] })
    const fetchFn = fakeFetch((u) => (FIXTURE_ROUTES[u] ? { body: fx(FIXTURE_ROUTES[u]) } : undefined))
    const { feed } = await runAll(store, { now: Date.parse('2026-12-09T05:10:00Z'), fetchFn, sleep: async () => {} })
    const all = [...feed.news.items, ...feed.issues.items, ...feed.releases.items]
    expect(all.length).toBeGreaterThan(0)
    const months = new Set(all.map((i) => i.publishedAt.slice(0, 7)))
    for (const m of months) {
      const doc = JSON.parse(joinMonth(m, [1, 2, 3, 4, 5].map((n) => store.archive.get(`${m}:w${n}`))) as string)
      const have = new Set([...doc.news, ...doc.issues, ...doc.releases].map((i: NewsItem) => i.id))
      for (const i of all.filter((x) => x.publishedAt.startsWith(m))) expect(have.has(i.id)).toBe(true)
      expect(have.size).toBe(doc.news.length + doc.issues.length + doc.releases.length)
    }
  })
})

describe('archive 실패 격리', () => {
  it('writeArchive가 throw해도 runAll은 feed를 저장하고 예외를 삼킨다(log)', async () => {
    const store = memoryStore()
    store.robots.set('forum.fractalaudio.com', { at: '2026-12-09T05:09:00.000Z', disallow: [] })
    store.writeArchive = async () => {
      throw new Error('kv down')
    }
    const logs: unknown[][] = []
    const spy = vi.spyOn(console, 'log').mockImplementation((...a) => void logs.push(a))
    try {
      const fetchFn = fakeFetch((u) => (FIXTURE_ROUTES[u] ? { body: fx(FIXTURE_ROUTES[u]) } : undefined))
      const r = await runAll(store, { now: Date.parse('2026-12-09T05:10:00Z'), fetchFn, sleep: async () => {} })
      expect(r.feedChanged).toBe(true)
      expect(store.feed()).toBeDefined()
      expect(logs.flat().join(' ')).toContain('archive: kv down')
    } finally {
      spy.mockRestore()
    }
  })
})

describe('CPU 측정 (설계서 W1 #11)', () => {
  it('chunk 300KB + ids 70KB: decode + merge(20건) + encode 중앙값', () => {
    const base = Array.from({ length: 600 }, (_, i) =>
      item(String(100000 + i), `2026-12-${String(22 + (i % 7)).padStart(2, '0')}T${String(i % 24).padStart(2, '0')}:00:00.000Z`, {
        title: `Synthetic forum thread title number ${i} about presets and tone matching`.padEnd(90, '.'),
        author: 'someone',
        forum: { id: 59, name: 'News and Announcements' },
        replies: i,
        tr: { ko: '합성 번역 제목입니다 '.repeat(3), ja: '合成翻訳タイトルです'.repeat(3) },
      }),
    )
    const text = encodeChunk(mergeChunk(empty(), base))
    const idMap: MonthIds = Object.fromEntries(Array.from({ length: 1500 }, (_, i) => [String(100000 + i), [4, 'news']]))
    const idsText = JSON.stringify(idMap)
    const fresh = Array.from({ length: 20 }, (_, i) => item(String(200000 + i), '2026-12-25T00:00:00.000Z', { replies: i }))
    const times: number[] = []
    for (let r = 0; r < 20; r++) {
      const t = performance.now()
      const merged = mergeChunk(decodeChunk(text), [...fresh, ...base.slice(0, 5)])
      const idm = JSON.parse(idsText) as MonthIds
      for (const x of merged.news) idm[x.id] = [4, 'news']
      encodeChunk(merged)
      JSON.stringify(idm)
      times.push(performance.now() - t)
    }
    const median = times.sort((a, b) => a - b)[10] as number
    console.log(`chunk ${text.length}B ids ${idsText.length}B median ${median.toFixed(2)}ms`)
    expect(median).toBeLessThan(50)
  })
})

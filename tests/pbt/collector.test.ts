// 속성 기반 테스트(PBT): 아카이브 교차 조합·KV 행동 시퀀스·mergeReleases. 설계 = projects/fractdoc/plan-tear-tests.md §3.
// 고정 seed + 적은 runs로 `npm test`에 포함. 깊게 탐색: PBT_PROFILE=nightly npx vitest run tests/pbt/collector.test.ts
import { expect } from 'vitest'
import { gen, property } from '@anomaly/tear/pbt'
import { propTest } from '@anomaly/tear/pbt/vitest'
import { archiveFeed, chunkOf, decodeChunk, joinMonth } from '../../src/archive.ts'
import { JOBS, mergeReleases } from '../../src/rules.ts'
import { runAll } from '../../src/run.ts'
import { type KV, kvStore } from '../../src/store.ts'
import type { ArchiveIndex, ArchiveItem, MonthIds, NewsFeed, NewsItem, NewsKind, Section, SourceState } from '../../src/types.ts'
import { FIXTURE_ROUTES, fx, memoryStore } from '../helpers.ts'

const SEED = 20261215
const OPTS = { seed: SEED, maxRuns: 25 }
const DAY = 86_400_000
const MIN = 60_000
const KINDS: NewsKind[] = ['news', 'issue', 'release']
const RANK: Record<NewsKind, number> = { news: 1, issue: 2, release: 3 }
const SECTION: Record<NewsKind, Section> = { news: 'news', issue: 'issues', release: 'releases' }

// ── 공통 생성기 ─────────────────────────────────────────────

const whenGen = gen
  .record({
    base: gen.constantFrom('2026-01-28', '2026-02-26', '2026-12-29'), // 28~31일·연말 경계
    day: gen.int({ min: 0, max: 6 }),
    hour: gen.int({ min: 0, max: 23 }),
  })
  .map((w) => new Date(Date.parse(`${w.base}T00:00:00Z`) + w.day * DAY + w.hour * 3_600_000).toISOString())
const kindGen = gen.constantFrom<NewsKind>(...KINDS)
const optGen = <T extends string>(...v: T[]) => gen.option(gen.constantFrom<T>(...v), { nil: undefined })

const mk = (id: number, kind: NewsKind, publishedAt: string, tr?: string, dl?: string): NewsItem => ({
  source: 'forum',
  id: `forum:${id}`,
  title: `t${id}`,
  url: `https://x.test/${id}`,
  publishedAt,
  kind,
  tr: tr === undefined ? undefined : { ko: tr },
  downloadUrl: dl,
})
const itemGen = gen
  .record({ id: gen.int({ min: 1, max: 12 }), kind: kindGen, when: whenGen, tr: optGen('a', 'b'), dl: optGen('u1', 'u2') })
  .map((r) => mk(r.id, r.kind, r.when, r.tr, r.dl))
const dedupe = (items: NewsItem[]) => [...new Map([...items].reverse().map((i) => [i.id, i])).values()].reverse()

const feedOf = (items: NewsItem[]): NewsFeed => {
  const sec = (k: NewsKind) => ({ items: items.filter((i) => i.kind === k), sources: 1, failing: 0, oldestOkAt: null })
  return { v: 1, generatedAt: '', news: sec('news'), issues: sec('issue'), releases: sec('release') }
}

// ── (a) 아카이브 ────────────────────────────────────────────

type Found = { m: string; n: number; s: Section; it: ArchiveItem }
async function scan(store: ReturnType<typeof memoryStore>): Promise<Found[]> {
  const index = JSON.parse((await store.readArchive('index')) ?? '{"months":[]}') as ArchiveIndex
  const out: Found[] = []
  for (const m of index.months)
    for (let n = 1; n <= 5; n++) {
      const c = decodeChunk(await store.readArchive(`${m}:w${n}`))
      for (const s of Object.keys(c) as Section[]) for (const it of c[s]) out.push({ m, n, s, it })
    }
  return out
}
const applyAll = async (feeds: NewsItem[][]) => {
  const store = memoryStore()
  for (const f of feeds) await archiveFeed(store, feedOf(dedupe(f)))
  return store
}
const feedsGen = gen.array(gen.array(itemGen, { minLength: 1, maxLength: 6 }), { minLength: 1, maxLength: 4 })

propTest('archive-join-parses', OPTS, property(feedsGen, async (feeds) => {
  const store = await applyAll(feeds)
  const index = JSON.parse((await store.readArchive('index')) as string) as ArchiveIndex
  for (const m of index.months) {
    const chunks = await Promise.all([1, 2, 3, 4, 5].map((n) => store.readArchive(`${m}:w${n}`)))
    const doc = JSON.parse(joinMonth(m, chunks) as string) as Record<Section, unknown[]>
    const total = doc.news.length + doc.issues.length + doc.releases.length
    const ids = JSON.parse((await store.readArchive(`${m}:ids`)) as string) as MonthIds
    const c = index.counts[m] as Record<Section, number>
    expect(total, `${m} sections vs ids`).toBe(Object.keys(ids).length)
    expect(c.news + c.issues + c.releases, `${m} counts`).toBe(total)
  }
}))

propTest('archive-kind-promote', OPTS, property(
  gen.int({ min: 1, max: 12 }), whenGen, gen.array(kindGen, { minLength: 1, maxLength: 5 }),
  async (id, when, kinds) => {
    const store = await applyAll(kinds.map((k) => [mk(id, k, when)]))
    const found = await scan(store)
    const top = kinds.reduce((a, b) => (RANK[b] > RANK[a] ? b : a))
    expect(found).toHaveLength(1)
    expect(found[0]?.it.kind).toBe(top)
    expect(found[0]?.s).toBe(SECTION[top])
  },
))

propTest('archive-keep-fields', OPTS, property(
  gen.int({ min: 1, max: 12 }),
  gen.array(gen.record({ when: whenGen, tr: optGen('a', 'b', 'c'), dl: optGen('u1', 'u2') }), { minLength: 1, maxLength: 5 }),
  async (id, steps) => {
    const store = await applyAll(steps.map((s) => [mk(id, 'news', s.when, s.tr, s.dl)]))
    const found = await scan(store)
    expect(found).toHaveLength(1)
    const it = (found[0] as Found).it
    const last = <T>(f: (s: (typeof steps)[number]) => T | undefined) => steps.map(f).filter((v) => v !== undefined).at(-1)
    const tr = last((s) => s.tr)
    expect(it.tr).toEqual(tr === undefined ? undefined : { ko: tr })
    expect(it.downloadUrl).toBe(last((s) => s.dl))
    expect(it.publishedAt).toBe((steps[0] as (typeof steps)[number]).when)
  },
))

// H2 수정(archive:months) 반영 후라 월 경계를 넘는 이동도 생성한다
propTest('archive-month-edge', OPTS, property(feedsGen, async (feeds) => {
  const store = await applyAll(feeds)
  const first = new Map<string, string>()
  for (const f of feeds) for (const it of dedupe(f)) if (!first.has(it.id)) first.set(it.id, it.publishedAt)
  const found = await scan(store)
  expect(found.length).toBe(first.size)
  for (const { n, it } of found) expect(n, it.id).toBe(chunkOf(first.get(it.id) as string))
}))

// ── (b) KV 행동 시퀀스 ──────────────────────────────────────

class FakeKV implements KV {
  m = new Map<string, string>()
  failPuts = 0
  // await로 한 틱 양보해 겹친 실행이 서로 끼어들게 한다
  async get(k: string) {
    await Promise.resolve()
    return this.m.get(k) ?? null
  }
  async put(k: string, v: string) {
    await Promise.resolve()
    if (this.failPuts > 0) {
      this.failPuts--
      throw new Error('KV put limit')
    }
    this.m.set(k, v)
  }
}

type Resp = 'ok' | '500' | '429' | 'throw' | 'empty'
const FIXTURE_JOBS = JOBS.filter((j) => FIXTURE_ROUTES[j.url]) // fixture 없는 소스는 항상 404
const URL_ID = new Map(FIXTURE_JOBS.map((j) => [j.url, j.id]))
const ROBOTS = 'https://forum.fractalaudio.com/robots.txt'
const TRACKED = JOBS.filter((j) => j.kind !== 'rel').map((j) => j.id) // rel은 누적값이라 (c)가 맡는다
const respGen = gen.array(gen.constantFrom<Resp>('ok', '500', '429', 'throw', 'empty'), { minLength: FIXTURE_JOBS.length, maxLength: FIXTURE_JOBS.length })

type Action =
  | { t: 'run' }
  | { t: 'kvFail'; n: number }
  | { t: 'legacy'; i: number }
  | { t: 'overlap' }
  | { t: 'tick'; ms: number }
  | { t: 'responses'; r: Resp[] }
const actionGen = gen.oneOf<Action>([
  gen.constant<Action>({ t: 'run' }),
  gen.constant<Action>({ t: 'run' }),
  gen.constant<Action>({ t: 'run' }),
  gen.constantFrom(1, 3).map((n): Action => ({ t: 'kvFail', n })),
  gen.int({ min: 0, max: 18 }).map((i): Action => ({ t: 'legacy', i })),
  gen.constant<Action>({ t: 'overlap' }),
  gen.constantFrom(30 * MIN, 6 * 60 * MIN, 7 * DAY).map((ms): Action => ({ t: 'tick', ms })),
  respGen.map((r): Action => ({ t: 'responses', r })),
])

const toResp = (r: Resp[]) => new Map(FIXTURE_JOBS.map((j, i) => [j.id, r[i] as Resp]))
const bundleOf = (kv: FakeKV) => JSON.parse(kv.m.get('sources') ?? '{}') as Record<string, SourceState>
const idsOf = (s: SourceState | undefined) => JSON.stringify(s?.rows.map((r) => r.id))
const fingerprint = (text: string) => JSON.stringify({ ...JSON.parse(text), generatedAt: '' })

let baselineP: Promise<Map<string, string>> | undefined
/** 전부 ok일 때 소스별 rows id 목록(문자열). fixture는 고정이라 ok 응답은 항상 같은 rows를 낸다 */
const baseline = () =>
  (baselineP ??= (async () => {
    const store = memoryStore()
    await runAll(store, { now: Date.parse('2026-12-09T05:10:00Z'), fetchFn: fetcher(toResp(FIXTURE_JOBS.map(() => 'ok'))), sleep: async () => {}, gapMs: 0, apiKey: '' })
    return new Map(TRACKED.map((id) => [id, idsOf(store.sources.get(id))]))
  })())

const fetcher = (resp: Map<string, Resp>) => async (url: string) => {
  await Promise.resolve()
  if (url === ROBOTS) return new Response(fx('robots.txt'))
  const kind = resp.get(URL_ID.get(url) ?? '') ?? 'ok'
  if (!URL_ID.has(url)) return new Response('', { status: 404 })
  if (kind === 'throw') throw new Error('net')
  if (kind === 'ok') return new Response(fx(FIXTURE_ROUTES[url] as string))
  if (kind === 'empty') return new Response('')
  return new Response('', { status: Number(kind) })
}

const ALL_OK = FIXTURE_JOBS.map((): Resp => 'ok')
const ALL_500 = FIXTURE_JOBS.map((): Resp => '500')
propTest('kv-behavior-sequence', OPTS, property(respGen, gen.array(actionGen, { minLength: 1, maxLength: 8 }), async (r0, actions) => {
  const base = await baseline()
  const kv = new FakeKV()
  let resp = toResp(r0)
  let now = Date.parse('2026-12-09T05:10:00Z')
  const last = new Map(TRACKED.map((id) => [id, '[]'])) // 마지막 ok rows (초기: 한 번도 ok 아님 = 빈 rows)
  const unsure = new Set<string>() // 겹침·예외 뒤 모델을 신뢰할 수 없는 소스
  const legacy = new Set<string>()
  const opts = (t: number) => ({ now: t, fetchFn: fetcher(resp), sleep: async () => {}, gapMs: 0, apiKey: '' })

  for (const a of actions) {
    if (a.t === 'tick') now += a.ms
    else if (a.t === 'responses') resp = toResp(a.r)
    else if (a.t === 'kvFail') kv.failPuts = a.n
    else if (a.t === 'legacy') {
      const b = bundleOf(kv)
      const ids = Object.keys(b)
      if (!ids.length) continue
      const id = ids[a.i % ids.length] as string
      kv.m.set(`src:${id}`, JSON.stringify(b[id]))
      delete b[id]
      kv.m.set('sources', JSON.stringify(b))
      legacy.add(id)
    } else if (a.t === 'overlap') {
      const before = bundleOf(kv)
      for (const j of JOBS) {
        const old = kv.m.get(`src:${j.id}`) // 레거시 키에 남은 직전 상태도 "직전"이다
        if (!before[j.id] && old) before[j.id] = JSON.parse(old) as SourceState
      }
      await Promise.allSettled([runAll(kvStore(kv), opts(now)), runAll(kvStore(kv), opts(now + MIN))])
      now += MIN // 시계 규칙: 다음 run이 과거로 돌아가지 않게
      for (const id of TRACKED) unsure.add(id)
      // overlap-no-corruption: 어느 한 실행의 묶음이 통째로 이겼다(LWW). 파싱 가능·rows가 알려진 상태 중 하나
      const feed = kv.m.get('feed')
      if (feed) JSON.parse(feed)
      const b = bundleOf(kv)
      const ERR: Record<Resp, string | undefined> = { ok: undefined, '500': 'http 500', '429': 'http 429', throw: 'net', empty: 'empty' }
      for (const j of JOBS) {
        const st = b[j.id]
        // 묶음은 통째 LWW라 소스 누락이 없어야 한다(첫 쓰기 전·레거시 대기 중·전부 실패한 경우만 예외)
        if (kv.m.has('sources') && !legacy.size) expect(st, `overlap lost ${j.id}`).toBeDefined()
        if (!st) continue
        if (TRACKED.includes(j.id)) expect([base.get(j.id), '[]', last.get(j.id)], j.id).toContain(idsOf(st))
        // err·okAt도 두 실행(또는 직전) 중 하나의 결과여야 한다
        const kind = resp.get(j.id)
        const errs = [before[j.id]?.err, kind === undefined ? 'http 404' : ERR[kind]]
        expect(errs, `${j.id} err`).toContain(st.err)
        const okAts = [before[j.id]?.okAt, new Date(now - MIN).toISOString(), new Date(now).toISOString()]
        expect(okAts, `${j.id} okAt`).toContain(st.okAt)
      }
    } else {
      let res: Awaited<ReturnType<typeof runAll>>
      try {
        res = await runAll(kvStore(kv), opts(now))
      } catch {
        for (const id of TRACKED) unsure.add(id) // 쓰기 실패: 어디까지 저장됐는지 모른다
        continue
      }
      const b = bundleOf(kv)
      // recover-after-put-failure: 예외 없이 끝났으면 run:at·sources·feed가 이 run 결과와 같다
      expect(kv.m.get('run:at')).toBe(new Date(now).toISOString())
      expect(fingerprint(kv.m.get('feed') as string)).toBe(JSON.stringify({ ...res.feed, generatedAt: '' }))
      for (const r of res.results) {
        if (r.outcome === 'failed') expect(b[r.id]?.err, r.id).toBe(r.err)
        else expect(b[r.id], r.id).toBeDefined()
      }
      // bundle-read-after-flush
      for (const id of Object.keys(b)) expect(await kvStore(kv).readSource(id), id).toEqual(b[id])
      for (const id of legacy) expect(b[id], `legacy ${id}`).toBeDefined()
      legacy.clear()
      // rows-kept-on-failure
      for (const r of res.results) {
        if (!TRACKED.includes(r.id)) continue
        if (r.outcome !== 'failed') {
          last.set(r.id, base.get(r.id) as string)
          unsure.delete(r.id)
        }
        if (!unsure.has(r.id)) expect(idsOf(b[r.id]), r.id).toBe(last.get(r.id))
      }
    }
  }
})
  // 게이트 설정(고정 seed)에서도 잡히도록 변이 시나리오를 고정한다
  .example([ALL_OK, [{ t: 'run' }, { t: 'responses', r: ALL_500 }, { t: 'run' }]]) // 실패해도 rows 유지
  .example([ALL_OK, [{ t: 'run' }, { t: 'legacy', i: 0 }, { t: 'run' }]]), // 레거시 키만 있는 run도 묶음으로 이행(flush)
)


// ── (c) mergeReleases ───────────────────────────────────────

const NOW = Date.parse('2026-12-09T05:10:00Z')
// id 6개 이하·180일 이내로 한정: 20개 절단·만료·동률 경계(H6)가 끼어들지 않는다
const relGen = gen
  .record({ id: gen.int({ min: 1, max: 6 }), ago: gen.int({ min: 0, max: 170 }), title: gen.constantFrom('a', 'b', 'c') })
  .map((r): NewsItem => ({ ...mk(r.id, 'release', new Date(NOW - r.ago * DAY).toISOString()), title: r.title }))
const batchesGen = gen.array(gen.array(relGen, { minLength: 0, maxLength: 5 }), { minLength: 1, maxLength: 4 })

propTest('release-earliest-seen', OPTS, property(batchesGen, (batches) => {
  let rows: NewsItem[] = []
  const min = new Map<string, string>()
  for (const b of batches) {
    rows = mergeReleases(rows, b, NOW)
    for (const it of b) if (!min.has(it.id) || it.publishedAt < (min.get(it.id) as string)) min.set(it.id, it.publishedAt)
  }
  expect(rows.map((r) => [r.id, r.publishedAt]).sort()).toEqual([...min].sort())
}))

propTest('release-idempotent', OPTS, property(batchesGen, gen.array(relGen, { minLength: 0, maxLength: 5 }), (batches, fresh) => {
  const prev = batches.reduce<NewsItem[]>((p, b) => mergeReleases(p, b, NOW), [])
  const once = mergeReleases(prev, fresh, NOW)
  expect(mergeReleases(once, fresh, NOW)).toEqual(once)
}))

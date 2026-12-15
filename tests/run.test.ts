import { describe, expect, it } from 'vitest'
import { FORUM_HOST, JOBS, ROBOTS_TTL_MS } from '../src/rules.ts'
import { REQUEST_GAP_MS, runAll, UA } from '../src/run.ts'
import type { SourceState } from '../src/types.ts'
import { FIXTURE_ROUTES, fakeFetch, fx, memoryStore } from './helpers.ts'

const T0 = Date.parse('2026-12-09T05:10:00Z')
const MIN = 60_000
const ROBOTS_URL = `https://${FORUM_HOST}/robots.txt`

const fixtureFetch = () =>
  fakeFetch((u) => (FIXTURE_ROUTES[u] ? { body: fx(FIXTURE_ROUTES[u]) } : undefined))

/** 대기 시간을 기록만 하고 실제로 기다리지 않는다 */
const collect = (store: ReturnType<typeof memoryStore>, fetchFn: ReturnType<typeof fakeFetch>, now = T0) => {
  const sleeps: number[] = []
  return runAll(store, {
    now,
    fetchFn,
    sleep: async (ms) => {
      sleeps.push(ms)
    },
  }).then((r) => Object.assign(r, { sleeps }))
}

const seedRobots = (store: ReturnType<typeof memoryStore>, at = T0 - MIN, disallow = ['/whats-new/']) => {
  store.robots.set(FORUM_HOST, { at: new Date(at).toISOString(), disallow })
}
const src = (store: ReturnType<typeof memoryStore>, id: string) => store.sources.get(id) as SourceState

describe('1회 전체 수집 — robots·요청 수·간격', () => {
  it('robots 상태가 없으면 robots.txt를 먼저 받고 이어서 소스 19개를 JOBS 순서로 요청한다 (20건)', async () => {
    const store = memoryStore()
    const f = fixtureFetch()
    const r = await collect(store, f)
    expect(r.requests).toBe(20)
    expect(f.calls[0]).toBe(ROBOTS_URL)
    expect(f.calls.slice(1)).toEqual(JOBS.map((j) => j.url))
    expect(store.robots.get(FORUM_HOST)?.disallow).toContain('/whats-new/')
  })

  it('요청 사이에 2초를 둔다 (20건이면 19번 대기, 첫 요청 전에는 대기 없음)', async () => {
    expect(REQUEST_GAP_MS).toBe(2000)
    const r = await collect(memoryStore(), fixtureFetch())
    expect(r.sleeps).toHaveLength(19)
    expect(r.sleeps.every((ms) => ms === 2000)).toBe(true)
  })

  it('모든 요청에 UA를 명시한다', async () => {
    expect(UA).toBe('fractdoc-news/1.0 (+https://github.com/mo-zza/fractdoc-news)')
    const f = fixtureFetch()
    await collect(memoryStore(), f)
    expect(new Set(f.agents)).toEqual(new Set([UA]))
  })

  it('robots는 7일 유효: 다음 실행은 소스 19건만, 7일이 지나면 다시 받는다', async () => {
    const store = memoryStore()
    await collect(store, fixtureFetch())
    const f2 = fixtureFetch()
    expect((await collect(store, f2, T0 + 30 * MIN)).requests).toBe(19)
    expect(f2.calls).not.toContain(ROBOTS_URL)

    const f3 = fixtureFetch()
    await collect(store, f3, T0 + ROBOTS_TTL_MS + 2 * MIN)
    expect(f3.calls[0]).toBe(ROBOTS_URL)
    expect(f3.calls).toHaveLength(20)
  })

  it('robots가 경로를 막으면 소스를 요청하지 않고 전부 err=robots로 기록한다', async () => {
    const store = memoryStore()
    seedRobots(store, T0, ['/forums/'])
    const f = fixtureFetch()
    const r = await collect(store, f)
    expect(r.requests).toBe(0)
    expect(f.calls).toHaveLength(0)
    expect(r.results.every((x) => x.outcome === 'failed' && x.err === 'robots')).toBe(true)
    expect(src(store, 'list-164').err).toBe('robots')
  })
})

describe('1회 전체 수집 — 실패·변경 없음', () => {
  it('실패(HTTP·원시 0개·네트워크 예외)하면 마지막 성공본 rows를 유지하고 err·errAt만 갱신한다', async () => {
    const store = memoryStore()
    seedRobots(store, T0)
    await collect(store, fixtureFetch(), T0)
    const good = src(store, 'rss-59')
    expect(good.rows).toHaveLength(20)

    const r503 = await collect(store, fakeFetch(() => ({ status: 503 })), T0 + 30 * MIN)
    expect(r503.results.find((x) => x.id === 'rss-59')).toMatchObject({ outcome: 'failed', err: 'http 503' })
    const after = src(store, 'rss-59')
    expect(after.rows).toEqual(good.rows)
    expect(after).toMatchObject({ okAt: good.okAt, err: 'http 503' })
    expect(after.errAt).toBe(new Date(T0 + 30 * MIN).toISOString())

    // 200인데 원시 항목 0개(형식 변경) = 실패
    const empty = await collect(
      store,
      fakeFetch(() => ({ body: '<rss><channel></channel></rss>' })),
      T0 + 60 * MIN,
    )
    expect(empty.results.find((x) => x.id === 'rss-59')?.err).toBe('empty')
    expect(src(store, 'rss-59').rows).toEqual(good.rows)

    // 네트워크 예외
    const boom = fakeFetch(() => undefined)
    const throwing = Object.assign(
      async () => {
        throw new Error('network down')
      },
      { calls: boom.calls, agents: boom.agents },
    )
    await collect(store, throwing, T0 + 90 * MIN)
    expect(src(store, 'rss-59')).toMatchObject({ err: 'network down' })
    expect(src(store, 'rss-59').rows).toEqual(good.rows)

    // 복구되면 err가 사라지고 failing이 풀린다
    const healed = await collect(store, fixtureFetch(), T0 + 120 * MIN)
    expect(src(store, 'rss-59').err).toBeUndefined()
    expect(src(store, 'rss-59').rows).toHaveLength(20)
    expect(healed.feed.news.failing).toBe(0)
  })

  it('아카이브 쓰기가 한 번 실패해도 피드가 같은 다음 실행에서 회복한다', async () => {
    const store = memoryStore()
    seedRobots(store, T0)
    const orig = store.writeArchive
    let failed = false
    store.writeArchive = async (n, t) => {
      if (!failed) {
        failed = true
        throw new Error('quota')
      }
      return orig(n, t)
    }
    const first = await collect(store, fixtureFetch(), T0)
    expect(store.archive.size).toBe(0)
    const again = await collect(store, fixtureFetch(), T0 + 30 * MIN)
    expect(again.feedChanged).toBe(false)
    expect(store.archive.size).toBeGreaterThan(0)
    expect(first.feed.news.items.length).toBeGreaterThan(0)
  })

  it('내용이 같으면 파일 쓰기 0회·피드 미갱신 (okAt 갱신은 6시간 간격)', async () => {
    const store = memoryStore()
    seedRobots(store, T0)
    const first = await collect(store, fixtureFetch(), T0)
    expect(first.feedChanged).toBe(true)
    const before = store.writes
    const feedBefore = store.feed()

    const again = await collect(store, fixtureFetch(), T0 + 30 * MIN)
    expect(again.feedChanged).toBe(false)
    expect(store.writes).toBe(before)
    expect(store.feed()).toBe(feedBefore)

    // 6시간이 지나면 okAt만이라도 갱신한다
    const later = await collect(store, fixtureFetch(), T0 + 6 * 60 * MIN)
    expect(later.results.some((x) => x.outcome === 'updated')).toBe(true)
    expect(store.writes).toBeGreaterThan(before)
  })

  it('이미 같은 사유로 실패 중이면 실패를 반복해서 쓰지 않는다', async () => {
    const store = memoryStore()
    seedRobots(store, T0)
    const bad = () => fakeFetch(() => ({ status: 500 }))
    await collect(store, bad(), T0)
    const afterFirst = store.writes
    await collect(store, bad(), T0 + 30 * MIN)
    await collect(store, bad(), T0 + 60 * MIN)
    expect(store.writes).toBe(afterFirst)
  })

  it('소스 내용이 바뀌면 피드가 갱신된다', async () => {
    const store = memoryStore()
    seedRobots(store, T0)
    const first = await collect(store, fixtureFetch(), T0)
    const title = first.feed.news.items[0]?.title as string
    const changed = fakeFetch((u) =>
      FIXTURE_ROUTES[u]
        ? { body: fx(FIXTURE_ROUTES[u]).replaceAll(title, `${title} (edited)`) }
        : undefined,
    )
    const r = await collect(store, changed, T0 + 30 * MIN)
    expect(r.feedChanged).toBe(true)
    expect(r.feed.news.items.some((i) => i.title === `${title} (edited)`)).toBe(true)
    expect(JSON.parse(store.feed() as string).news.items[0].title).toBe(`${title} (edited)`)
  })

  it('릴리스 소스: 공식 글만 누적하고, 매칭 0건이면 probe를 남기고 unclassified', async () => {
    const store = memoryStore()
    seedRobots(store, T0)
    await collect(store, fixtureFetch(), T0)
    const s = src(store, 'rel-100')
    expect(s.rows.map((r) => r.title)).toEqual([
      'Axe-Fx III Firmware 34.00 Public Beta',
      'Axe-Fx III Firmware 33.02 Release',
    ])
    expect(s.rows[0]).toMatchObject({ kind: 'release', product: 'Axe-Fx III', channel: 'beta' })
    expect(s.raw).toBe(20)
    expect(s.probe).toBeUndefined()

    // 판별 실패 상황: 같은 제목인데 공식 작성자가 아니면 rows 0 + probe
    const store2 = memoryStore()
    seedRobots(store2, T0)
    const body = fx('forum-100.rss').replaceAll(
      '<dc:creator>FractalAudio</dc:creator>',
      '<dc:creator>someone</dc:creator>',
    )
    const r = await collect(
      store2,
      fakeFetch((u) => (u.endsWith('axe-fx-iii-discussion.100/index.rss') ? { body } : undefined)),
      T0,
    )
    const u = src(store2, 'rel-100')
    expect(u.rows).toEqual([])
    expect(u.probe).toHaveLength(5)
    expect(r.feed.releases.status).toBe('unclassified')
  })
})

describe('1회 전체 수집 — robots fail-closed', () => {
  it('이전 값 없이 robots.txt가 5xx면 소스를 요청하지 않고(err=robots) 1시간 뒤 재시도한다', async () => {
    const store = memoryStore()
    const down = fakeFetch(() => ({ status: 503 }))
    const r1 = await collect(store, down, T0)
    expect(down.calls).toEqual([ROBOTS_URL]) // 소스 요청 없음
    expect(r1.results).toHaveLength(19)
    expect(r1.results.every((x) => x.err === 'robots')).toBe(true)
    expect(src(store, 'list-164').err).toBe('robots')

    // 1시간 안: robots를 다시 받지 않고 계속 불허 → 요청 없음
    const r2 = await collect(store, down, T0 + 30 * MIN)
    expect(r2.requests).toBe(0)
    expect(down.calls).toHaveLength(1)

    // 1시간 뒤: robots 재시도 → 성공하면 같은 실행에서 정상 수집
    const f = fixtureFetch()
    const r3 = await collect(store, f, T0 + 61 * MIN)
    expect(f.calls[0]).toBe(ROBOTS_URL)
    expect(r3.requests).toBe(20)
    expect(src(store, 'list-164').err).toBeUndefined()
    expect(src(store, 'list-164').rows.length).toBeGreaterThan(0)
  })

  it('이전 robots 값이 있으면 5xx에도 이전 값을 유지하고 수집을 계속한다', async () => {
    const store = memoryStore()
    seedRobots(store, T0 - 8 * 86_400_000) // 만료
    const f = fakeFetch((u) =>
      u === ROBOTS_URL ? { status: 503 } : FIXTURE_ROUTES[u] ? { body: fx(FIXTURE_ROUTES[u]) } : undefined,
    )
    const r = await collect(store, f, T0)
    expect(store.robots.get(FORUM_HOST)?.disallow).toEqual(['/whats-new/'])
    expect(r.requests).toBe(20)
    expect(src(store, 'rss-59').rows).toHaveLength(20)
  })

  it('robots가 4xx면 전체 허용으로 본다', async () => {
    const store = memoryStore()
    const f = fakeFetch((u) =>
      u === ROBOTS_URL ? { status: 404 } : FIXTURE_ROUTES[u] ? { body: fx(FIXTURE_ROUTES[u]) } : undefined,
    )
    await collect(store, f, T0)
    expect(store.robots.get(FORUM_HOST)?.disallow).toEqual([])
    expect(src(store, 'rss-59').err).toBeUndefined()
  })
})

describe('1회 전체 수집 — 피드(프론트 계약)', () => {
  it('3섹션이 채워지고 저장된 feed.json이 계약 형태다', async () => {
    const store = memoryStore()
    const f = fixtureFetch()
    const { feed } = await collect(store, f)
    expect(f.calls).toHaveLength(20) // robots 1 + 소스 19

    expect(feed.v).toBe(1)
    expect(feed.generatedAt).toBe(new Date(T0).toISOString())
    expect(feed.news.items.length).toBeGreaterThan(0)
    expect(feed.news.items.length).toBeLessThanOrEqual(10)
    expect(feed.issues.items.length).toBeGreaterThan(0)
    expect(feed.releases.items.length).toBeGreaterThan(0)
    expect(feed.releases.status).toBeUndefined()
    expect(feed.news).toMatchObject({ sources: 1, failing: 0 })
    expect(
      feed.releases.items.some((i) => i.id === 'forum:223681' || i.title.includes('Fractal-Bot')),
    ).toBe(true)
    expect(feed.issues.items.every((i) => !i.title.includes('Firmware V3.00 Beta 4'))).toBe(true) // 고정글 제외
    expect(feed.issues.failing).toBeGreaterThan(0) // 픽스처 없는 목록은 404 → failing

    const saved = JSON.parse(store.feed() as string)
    expect(saved).toEqual(feed)
    for (const sec of [saved.news, saved.issues, saved.releases]) {
      expect(Object.keys(sec)).toEqual(expect.arrayContaining(['items', 'sources', 'failing', 'oldestOkAt']))
      expect(sec.items.every((i: Record<string, unknown>) => !('sticky' in i))).toBe(true)
    }
    expect(store.feed()?.endsWith('\n')).toBe(true)
  })
})

describe('flush', () => {
  it('잡 하나가 fetch 예외여도 나머지는 정상, flush 1회', async () => {
    const store = memoryStore()
    seedRobots(store)
    const inner = fakeFetch((u) => (FIXTURE_ROUTES[u] ? { body: fx(FIXTURE_ROUTES[u]) } : undefined))
    const fetchFn = ((u: string, i: Parameters<typeof inner>[1]) => {
      if (u.includes('forum-59') || u.includes('/news.59/index.rss')) throw new Error('boom')
      return inner(u, i)
    }) as typeof inner
    const r = await collect(store, fetchFn)
    expect(r.results.filter((x) => x.outcome === 'failed').length).toBeGreaterThan(0)
    expect(r.results.filter((x) => x.outcome === 'updated').length).toBeGreaterThan(0)
    expect(store.flushes).toBe(1)
  })

  it('수집 중 예외가 나도 flush하고, flush 예외는 전파한다', async () => {
    const store = memoryStore()
    store.readTranslations = async () => {
      throw new Error('mid')
    }
    seedRobots(store)
    await expect(collect(store, fixtureFetch())).rejects.toThrow('mid')
    expect(store.flushes).toBe(1)

    const bad = memoryStore()
    seedRobots(bad)
    bad.flush = async () => {
      throw new Error('flush fail')
    }
    await expect(collect(bad, fixtureFetch())).rejects.toThrow('flush fail')
  })

  it('성공·예외 양쪽 모두 run:at 1회 기록', async () => {
    const ok = memoryStore()
    seedRobots(ok)
    await collect(ok, fixtureFetch())
    expect(ok.runAts).toEqual([new Date(T0).toISOString()])

    const bad = memoryStore()
    bad.readTranslations = async () => {
      throw new Error('mid')
    }
    seedRobots(bad)
    await expect(collect(bad, fixtureFetch())).rejects.toThrow('mid')
    expect(bad.runAts).toHaveLength(1)
  })
})

import { describe, expect, it } from 'vitest'
import { parseForumList, parseForumRss } from '../src/parse.ts'
import {
  buildFeed,
  isRelease,
  JOBS,
  mergeReleases,
  OFFICIAL,
  toRelease,
} from '../src/rules.ts'
import type { NewsItem, SourceState } from '../src/types.ts'
import { fx } from './helpers.ts'

const NOW = Date.parse('2026-12-09T05:00:00Z')
const H = 3_600_000
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString()

const item = (o: Partial<NewsItem> & { id: string }): NewsItem => ({
  source: 'forum',
  title: o.id,
  url: `https://x/${o.id}`,
  publishedAt: iso(H),
  lastReplyAt: iso(H),
  kind: 'issue',
  forum: { id: 164, name: 'AM4 Discussion' },
  ...o,
})
const state = (rows: NewsItem[], o: Partial<SourceState> = {}): SourceState => ({
  rows,
  raw: rows.length,
  okAt: iso(H),
  ...o,
})

describe('news rules — 소스 목록', () => {
  it('JOBS는 19개(rss 1 + list 7 + rel 11)이고 id·URL이 모두 다르다. 포럼 전체 RSS는 없다', () => {
    expect(JOBS).toHaveLength(19)
    expect(JOBS[0]?.id).toBe('rss-59')
    expect(JOBS.some((j) => j.id === 'rss-all')).toBe(false)
    expect(new Set(JOBS.map((j) => j.id)).size).toBe(19)
    expect(new Set(JOBS.map((j) => j.url)).size).toBe(19)
    expect(JOBS.some((j) => j.id.startsWith('yt'))).toBe(false)
    expect(JOBS.filter((j) => j.kind === 'rss')).toHaveLength(1)
    expect(JOBS.filter((j) => j.kind === 'list')).toHaveLength(7)
    expect(JOBS.filter((j) => j.kind === 'rel')).toHaveLength(11)
  })
})

const D = 24 * H
const topic = (id: string, replies: number, o: Partial<NewsItem> = {}) =>
  item({ id, replies, publishedAt: iso(H), lastReplyAt: iso(H), ...o })
const ids = (xs: NewsItem[]) => xs.map((i) => i.id)

describe('news rules — 화제(issues)', () => {
  it('고정글·공식 작성자·답글 3 미만·시작일 72h 밖·News 게시판 글은 뺀다', () => {
    const rows = [
      topic('ok', 5),
      topic('edge', 3),
      topic('sticky', 900, { sticky: true }),
      topic('official', 900, { author: 'Michael Pickens' }),
      topic('few', 2),
      topic('old', 900, { publishedAt: iso(73 * H), lastReplyAt: iso(H) }),
    ]
    const news59 = topic('n59', 50, { forum: { id: 59, name: 'News' } })
    const feed = buildFeed({ 'list-164': state(rows), 'list-59': state([news59]) }, NOW)
    // 5건 미만이라 7일 fallback이 돌아도 위 제외 규칙은 그대로, 73h 글만 들어온다
    expect(ids(feed.issues.items)).toEqual(['ok', 'edge', 'old'])
    expect(feed.issues.items[0]).not.toHaveProperty('sticky')
    expect(feed.issues.items.every((i) => i.kind === 'issue' && !('score' in i))).toBe(true)
  })

  it('72h 창에서 5건 이상이면 7일 글은 쓰지 않는다', () => {
    const rows = [
      ...Array.from({ length: 5 }, (_, i) => topic(`n${i}`, 10 + i)),
      topic('week', 500, { publishedAt: iso(5 * D) }),
    ]
    const feed = buildFeed({ 'list-164': state(rows) }, NOW)
    expect(ids(feed.issues.items)).toEqual(['n4', 'n3', 'n2', 'n1', 'n0'])
  })

  it('72h 창에서 5건 미만이면 7일 창으로 다시 뽑는다 (7일 밖은 여전히 제외)', () => {
    const rows = [
      topic('a', 4),
      topic('b', 9, { publishedAt: iso(4 * D) }),
      topic('c', 20, { publishedAt: iso(6 * D) }),
      topic('x', 99, { publishedAt: iso(8 * D) }),
    ]
    const feed = buildFeed({ 'list-164': state(rows) }, NOW)
    expect(ids(feed.issues.items)).toEqual(['a', 'c', 'b'])
  })

  it('7일 보충은 3일 창 글을 먼저 두고 8개까지 채운다 (오래된 고답글 글이 최근 글을 밀어내지 않음)', () => {
    const rows = [
      topic('fresh', 3, { publishedAt: iso(H), lastReplyAt: iso(H) }),
      ...Array.from({ length: 8 }, (_, i) => topic(`old${i}`, 100 + i, { publishedAt: iso((4 + (i % 3)) * D) })),
    ]
    const got = ids(buildFeed({ 'list-100': state(rows) }, NOW).issues.items)
    expect(got).toHaveLength(8)
    expect(got[0]).toBe('fresh')
  })

  it('정렬은 답글 desc, 같으면 마지막 답글 desc. 목록 6개 합집합을 id 중복 없이 8건', () => {
    const tie1 = topic('tie-old', 7, { lastReplyAt: iso(5 * H) })
    const tie2 = topic('tie-new', 7, { lastReplyAt: iso(2 * H) })
    const many = Array.from({ length: 12 }, (_, i) => topic(`t${i}`, 10 + i))
    const feed = buildFeed(
      { 'list-164': state([tie1, tie2, ...many]), 'list-100': state(many.slice(0, 3)) },
      NOW,
    )
    expect(feed.issues.items).toHaveLength(8)
    expect(new Set(ids(feed.issues.items)).size).toBe(8)
    expect(ids(feed.issues.items).slice(0, 2)).toEqual(['t11', 't10'])
    const tail = buildFeed({ 'list-164': state([tie1, tie2]) }, NOW)
    expect(ids(tail.issues.items)).toEqual(['tie-new', 'tie-old'])
  })

  it('릴리스·공지와 id가 겹치면 화제에서 뺀다 (우선순위 릴리스 > 공지 > 화제)', () => {
    const rel = item({ id: 'r1', kind: 'release', product: 'AM4' })
    const notice = item({ id: 'n1', kind: 'news', replies: 80, forum: { id: 59, name: 'News' } })
    const feed = buildFeed(
      {
        'rel-164': state([rel]),
        'rss-59': state([notice]),
        'list-164': state([topic('r1', 50), topic('n1', 60), topic('h', 4)]),
      },
      NOW,
    )
    expect(ids(feed.releases.items)).toEqual(['r1'])
    expect(ids(feed.news.items)).toEqual(['n1'])
    expect(ids(feed.issues.items)).toEqual(['h'])
  })
})

describe('news rules — 공지(news)', () => {
  const nw = (id: string, o: Partial<NewsItem> = {}) =>
    item({ id, kind: 'news', forum: { id: 59, name: 'News' }, ...o })

  it('rss-59만 쓴다. rss-all 상태가 KV에 남아 있어도 읽지 않는다', () => {
    const feed = buildFeed(
      { 'rss-59': state([nw('a')]), 'rss-all': state([nw('stray')]) },
      NOW,
    )
    expect(ids(feed.news.items)).toEqual(['a'])
    expect(feed.news.sources).toBe(1)
  })

  it('마지막 활동 desc로 정렬하고(시작일 무관) 고정글도 포함한다. publishedAt에는 시작일을 보존한다', () => {
    const rss = [
      nw('new-start', { publishedAt: iso(H), lastReplyAt: iso(H) }),
      nw('old-start-hot', { publishedAt: iso(30 * D), lastReplyAt: iso(H / 2) }),
      nw('stuck', { publishedAt: iso(40 * D), lastReplyAt: iso(3 * H) }),
    ]
    const list = [nw('old-start-hot', { publishedAt: iso(30 * D) }), nw('stuck', { publishedAt: iso(40 * D), sticky: true })]
    const feed = buildFeed({ 'rss-59': state(rss), 'list-59': state(list) }, NOW)
    expect(ids(feed.news.items)).toEqual(['old-start-hot', 'new-start', 'stuck'])
    expect(feed.news.items[0]?.publishedAt).toBe(iso(30 * D))
    expect(feed.news.items[2]).not.toHaveProperty('sticky')
  })

  it('마지막 활동이 60일보다 오래됐으면 뺀다. 활동 시각이 없으면 시작일로 본다', () => {
    const rows = [
      nw('in', { publishedAt: iso(100 * D), lastReplyAt: iso(59 * D) }),
      nw('out', { publishedAt: iso(100 * D), lastReplyAt: iso(61 * D) }),
      nw('nolast-in', { publishedAt: iso(10 * D), lastReplyAt: undefined }),
      nw('nolast-out', { publishedAt: iso(70 * D), lastReplyAt: undefined }),
    ]
    const feed = buildFeed({ 'rss-59': state(rows) }, NOW)
    expect(ids(feed.news.items)).toEqual(['nolast-in', 'in'])
  })

  it('릴리스로 분류된 id는 빼고 최대 8건만 남긴다', () => {
    const rel = item({ id: 'r1', kind: 'release', product: 'AM4' })
    const rows = [nw('r1'), ...Array.from({ length: 10 }, (_, i) => nw(`n${i}`, { lastReplyAt: iso((i + 2) * H) }))]
    const feed = buildFeed({ 'rss-59': state(rows), 'rel-164': state([rel]) }, NOW)
    expect(feed.news.items).toHaveLength(8)
    expect(ids(feed.news.items)).not.toContain('r1')
    expect(ids(feed.news.items)[0]).toBe('n0')
  })
})

describe('news rules — 릴리스 판별', () => {
  const rel = parseForumRss(fx('forum-100.rss'), { id: 100, name: 'Axe-Fx III Discussion' }).filter(
    isRelease,
  )

  it('픽스처(Axe-Fx III RSS)에서 공식 작성자의 펌웨어 릴리스·베타만 잡고 사용자 글은 거른다', () => {
    expect(rel.map((r) => r.title)).toEqual([
      'Axe-Fx III Firmware 34.00 Public Beta',
      'Axe-Fx III Firmware 33.02 Release',
    ])
    // amandio의 "USB Firmware V 1.20 Release"는 제목은 맞지만 작성자가 공식이 아니다
    const usb = parseForumRss(fx('forum-100.rss'), { id: 100, name: 'x' }).find((r) =>
      r.title.startsWith('USB Firmware'),
    )
    expect(usb?.author).toBe('amandio')
    expect(usb && isRelease(usb)).toBe(false)
  })

  it('OFFICIAL은 픽스처의 username--staff 작성자와 일치한다 (iaresee 같은 일반 관리자는 제외)', () => {
    const staff = new Set<string>()
    for (const f of ['forum-59.html', 'forum-100.html', 'forum-164.html']) {
      for (const m of fx(f).matchAll(/<span class="username--staff[^"]*">([^<]+)</g))
        staff.add(m[1] as string)
    }
    expect([...staff].sort()).toEqual([...OFFICIAL].sort())
  })

  it('제품·채널: beta/rc → beta, 그 외 stable, 제품은 포럼 id 매핑', () => {
    const job = JOBS.find((j) => j.id === 'rel-100')
    const [beta, stable] = rel.map((r) => toRelease(r, job as NonNullable<typeof job>))
    expect(beta).toMatchObject({ kind: 'release', channel: 'beta', product: 'Axe-Fx III' })
    expect(stable).toMatchObject({ channel: 'stable' })
    const bot = parseForumRss(fx('forum-76.rss'), { id: 76, name: 'Fractal-Bot' }).filter(isRelease)
    expect(bot.map((r) => r.title)).toContain('Fractal-Bot 3.01.00')
    expect(bot.every((r) => r.author === 'Michael Pickens')).toBe(true)
  })

  it('AM4 Firmware V3.00 Beta 4(Joe Rogers)는 목록 HTML 작성자로도 판별된다', () => {
    const row = parseForumList(fx('forum-164.html'), { id: 164, name: 'AM4' }).find(
      (r) => r.id === 'forum:223681',
    )
    expect(row && isRelease(row)).toBe(true)
  })
})

describe('news rules — 릴리스 누적', () => {
  const r = (id: string, ageDays: number, extra: Partial<NewsItem> = {}) =>
    item({ id, kind: 'release', publishedAt: iso(ageDays * 24 * H), ...extra })

  it('기존 ∪ 신규를 id로 합치고 제목은 최신, 최초 관측 시각은 유지한다', () => {
    const merged = mergeReleases(
      [r('a', 5, { title: 'old title' })],
      [r('a', 1, { title: 'new title' }), r('b', 2)],
      NOW,
    )
    expect(merged.map((x) => x.id)).toEqual(['b', 'a'])
    const a = merged.find((x) => x.id === 'a')
    expect(a?.title).toBe('new title')
    expect(a?.publishedAt).toBe(iso(5 * 24 * H))
  })

  it('180일을 넘긴 항목은 버리고 소스당 20개까지만 보관한다', () => {
    const many = Array.from({ length: 25 }, (_, i) => r(`m${i}`, i + 1))
    expect(mergeReleases([], many, NOW)).toHaveLength(20)
    expect(mergeReleases([r('ancient', 181)], [r('fresh', 1)], NOW).map((x) => x.id)).toEqual([
      'fresh',
    ])
  })
})

describe('news rules — 피드 병합', () => {
  it('RSS 항목의 publishedAt을 같은 스레드의 목록 시작일로 보정한다(RSS pubDate=마지막 글)', () => {
    const rss = item({ id: 'forum:1', kind: 'news', publishedAt: iso(H), lastReplyAt: iso(H) })
    const list = item({ id: 'forum:1', publishedAt: iso(500 * H), sticky: true })
    const feed = buildFeed({ 'rss-59': state([rss]), 'list-59': state([list]) }, NOW)
    expect(feed.news.items[0]?.publishedAt).toBe(iso(500 * H))
  })

  it('릴리스 소스 raw 합 > 0인데 매칭 0건이면 unclassified + probe 5건', () => {
    const probe = ['a — x', 'b — y', 'c — z']
    const feed = buildFeed(
      {
        'rel-100': state([], { raw: 20, probe }),
        'rel-164': state([], { raw: 20, probe: ['d — w', 'e — v', 'f — u'] }),
      },
      NOW,
    )
    expect(feed.releases.status).toBe('unclassified')
    expect(feed.releases.items).toEqual([])
    expect(feed.releases.probe).toHaveLength(5)
  })

  it('수집 전(raw 0)이거나 매칭이 있으면 unclassified가 아니다', () => {
    expect(buildFeed({}, NOW).releases.status).toBeUndefined()
    const feed = buildFeed(
      { 'rel-100': state([item({ id: 'r', kind: 'release' })], { raw: 20 }) },
      NOW,
    )
    expect(feed.releases.status).toBeUndefined()
    expect(feed.releases.items).toHaveLength(1)
  })

  it('stale: failing = errAt > okAt 인 소스 수, oldestOkAt = 가장 오래된 okAt, 시간 기반 stale은 없다', () => {
    const feed = buildFeed(
      {
        'list-59': state([], { okAt: iso(3 * H), errAt: iso(H), err: 'http 503' }), // News 게시판: 화제 메타에 안 들어감
        'list-164': state([], { okAt: iso(3 * H), errAt: iso(H), err: 'http 503' }), // failing
        'list-100': state([], { okAt: iso(2 * H), errAt: iso(5 * H), err: 'old' }), // 이후 성공
        'list-139': state([], { okAt: iso(10 * H) }), // 오래됐지만 정상
        'list-114': state([], { okAt: undefined, errAt: iso(H), err: 'robots' }), // 한 번도 성공 못 함
      },
      NOW,
    )
    expect(feed.issues).toMatchObject({ sources: 6, failing: 2, oldestOkAt: iso(10 * H) })
    expect(buildFeed({}, NOW).issues).toMatchObject({ sources: 6, failing: 0, oldestOkAt: null })
    expect(feed.news.sources).toBe(1)
    expect(feed.releases.sources).toBe(11)
  })
})

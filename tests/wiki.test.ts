import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { KV } from '../src/store.ts'
import {
  allowed,
  CAP_MAX,
  CAP_MIN,
  commitMessage,
  deployState,
  type FetchFn,
  type LiveRev,
  nextIndex,
  planSync,
  ROBOTS_CONSENT,
  serializeIndex,
  STALE_AFTER_MS,
  syncWiki,
  WIKI_CRON,
  WIKI_UA,
  type WikiAttempts,
  type WikiIndex,
  type WikiSyncStatus,
} from '../src/wiki.ts'
import type { Env } from '../src/worker.ts'

const fx = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/wiki/${name}`, import.meta.url)), 'utf8')
const TOKEN = 'ghp_SECRET_TOKEN_123'
const NOW = Date.parse('2026-12-10T12:00:00Z')
const ROBOTS_KEY = 'robots:wiki.fractalaudio.com'

interface Page {
  revid: number
  size: number
  ts: string
  text?: string
  missing?: true
}
interface Opts {
  index: WikiIndex
  pages: Record<string, Page>
  patch?: number // PATCH refs 응답 상태
  wiki?: number // api.php 응답 상태
  wikiBody?: unknown // api.php 200 응답 본문 덮어쓰기
  github?: number // GET ref 응답 상태
  site?: { wikiTs: string; builtAt: string; orphans?: number } | 'fail'
  att?: WikiAttempts
  robots?: boolean // true면 robots를 KV에 미리 넣는다
  token?: string | null
  noSeedRobots?: boolean
}

const mkIndex = (titles: string[], revid = 1, ts?: string): WikiIndex =>
  Object.fromEntries(titles.map((t) => [t, { file: `${t.replaceAll(' ', '_')}.wiki`, revid, kb: 1, ...(ts ? { ts } : {}) }]))

/** 위키·GitHub·사이트를 흉내 내는 세계. log에 fetch와 KV put이 순서대로 쌓인다 */
function world(o: Opts) {
  const log: string[] = []
  const reqs: { url: string; method: string; headers: Record<string, string>; body?: any; redirect?: string }[] = []
  const m = new Map<string, string>()
  const kv: KV = {
    get: async (k) => m.get(k) ?? null,
    put: async (k, v) => {
      log.push(`put ${k}`)
      m.set(k, v)
    },
  }
  if (o.att) m.set('wiki:attempts', JSON.stringify(o.att))
  if (!o.noSeedRobots) m.set(ROBOTS_KEY, JSON.stringify({ at: new Date(NOW).toISOString(), disallow: ['/wiki/api.php'] }))
  const sleeps: number[] = []
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status })
  const fetchFn: FetchFn = async (url, init) => {
    const method = init.method ?? 'GET'
    const body = init.body ? JSON.parse(init.body) : undefined
    reqs.push({ url, method, headers: init.headers, body, redirect: init.redirect })
    log.push(`${method} ${url}`)
    const u = new URL(url)
    if (u.host === 'wiki.fractalaudio.com') {
      if (u.pathname === '/robots.txt') return new Response(fx('robots.txt'))
      if (o.wiki) return new Response('', { status: o.wiki })
      if (o.wikiBody) return json(o.wikiBody)
      const revids = u.searchParams.get('revids')
      const all = Object.entries(o.pages)
      if (revids) {
        const want = revids.split('|').map(Number)
        return json({
          query: {
            pages: all
              .filter(([, p]) => want.includes(p.revid))
              .map(([title, p]) => ({
                title,
                revisions: [{ revid: p.revid, slots: { main: { content: p.text ?? `text of ${title}` } } }],
              })),
          },
        })
      }
      const titles = (u.searchParams.get('titles') ?? '').split('|')
      return json({
        query: {
          pages: titles.map((title) => {
            const p = o.pages[title]
            if (!p || p.missing) return { title, missing: true }
            return { title, revisions: [{ revid: p.revid, timestamp: p.ts, size: p.size }] }
          }),
        },
      })
    }
    if (u.host === 'api.github.com') {
      const p = u.pathname.replace('/repos/mo-zza/fractdoc/', '')
      if (p === 'git/ref/heads/main') return o.github ? new Response('', { status: o.github }) : json({ object: { sha: 'head1' } })
      if (p === 'git/commits/head1') return json({ tree: { sha: 'tree1' } })
      if (p === 'contents/data/raw/wiki/index.json') return new Response(serializeIndex(o.index))
      if (p === 'git/trees') return json({ sha: 'tree2' })
      if (p === 'git/commits') return json({ sha: 'commit2' })
      if (p === 'git/refs/heads/main') return json({}, o.patch ?? 200)
    }
    if (u.host === 'www.fractdoc.com') return o.site && o.site !== 'fail' ? json(o.site) : new Response('', { status: 503 })
    return new Response('', { status: 404 })
  }
  const env: Env = { NEWS: kv, ...(o.token === null ? {} : { GITHUB_TOKEN: o.token ?? TOKEN }) }
  const run = (extra: Parameters<typeof syncWiki>[1] = {}) =>
    syncWiki(env, { fetchFn, sleep: async (ms) => void sleeps.push(ms), now: NOW, ...extra })
  const att = () => JSON.parse(m.get('wiki:attempts') ?? '{"cap":1000000,"open":[],"deaths":{}}') as WikiAttempts
  const writes = () => reqs.filter((r) => r.method !== 'GET' && r.url.includes('api.github.com'))
  return { run, m, log, reqs, sleeps, att, writes }
}

const pg = (revid: number, size = 100, ts = `2026-12-10T0${revid % 10}:00:00Z`): Page => ({ revid, size, ts })

afterEach(() => vi.restoreAllMocks())

describe('순수 함수', () => {
  it('serialize: 실제 index.json 바이트를 재현한다', () => {
    const raw = fx('index.json')
    expect(serializeIndex(JSON.parse(raw))).toBe(raw)
  })

  it('allowed: 정확 일치만 통과, 접두·다른 호스트·다른 경로는 차단', () => {
    const d = ['/wiki/api.php', '/wiki/index.php?']
    expect(allowed(d, 'wiki.fractalaudio.com', '/wiki/api.php')).toBe(true)
    expect(allowed(d, 'wiki.fractalaudio.com', '/wiki/api.php2')).toBe(false)
    expect(allowed(d, 'wiki.fractalaudio.com', '/wiki/index.php?title=x')).toBe(false)
    expect(allowed(d, 'forum.fractalaudio.com', '/wiki/api.php')).toBe(false)
    expect(allowed([], 'x.example', '/anything')).toBe(true) // robots가 허용하면 CONSENT 불필요
    expect(ROBOTS_CONSENT).toEqual([{ host: 'wiki.fractalaudio.com', path: '/wiki/api.php', grantedAt: '2026-12-10' }])
  })

  it('planSync size-cap: 600K·600K·10K → 1개 take, pending 2. 1.2MB 단일도 1개', () => {
    const index = mkIndex(['A', 'B', 'C'])
    const live: Record<string, LiveRev> = {
      A: { revid: 2, size: 600_000, ts: 't' },
      B: { revid: 2, size: 600_000, ts: 't' },
      C: { revid: 2, size: 10_000, ts: 't' },
    }
    const att = { cap: CAP_MAX, open: [], deaths: {} }
    expect(planSync(index, live, att)).toEqual({ take: ['A'], pending: 2, skipped: [] })
    expect(planSync(index, { A: { revid: 2, size: 1_200_000, ts: 't' } }, att).take).toEqual(['A'])
  })

  it('nextIndex: take는 revid·kb·ts 갱신, 나머지는 ts만 채우고 미룬 title은 불변', () => {
    const index = mkIndex(['A', 'B', 'C'])
    const live: Record<string, LiveRev> = {
      A: { revid: 2, size: 2048, ts: 'tA' },
      B: { revid: 2, size: 5, ts: 'tB' }, // 미룸
      C: { revid: 1, size: 5, ts: 'tC' }, // 불변
    }
    expect(nextIndex(index, live, ['A'])).toEqual({
      A: { file: 'A.wiki', revid: 2, kb: 2, ts: 'tA' },
      B: index.B,
      C: { ...index.C, ts: 'tC' },
    })
  })

  it('commitMessage: 제목 72자 초과면 "… +n", pending 줄은 pending>0일 때만', () => {
    const ch = (title: string) => ({ title, from: 1, to: 2, ts: 'T' })
    const short = commitMessage([ch('Amp block'), ch('Drive block')], 0)
    expect(short).toBe('wiki-sync: 2 pages (Amp block, Drive block)\n\nAmp block 1 → 2 (T)\nDrive block 1 → 2 (T)')
    const many = commitMessage(['Amp block', 'Drive block', 'Firmware release notes Axe Fx III', 'Reverb block'].map(ch), 2)
    const subject = many.split('\n')[0] as string
    expect(subject.length).toBeLessThanOrEqual(72)
    expect(subject).toMatch(/ … \+\d\)$/)
    expect(many.endsWith('\n\npending: 2 (size cap, next run)')).toBe(true)
  })

  it('deployState: live / pending / stale', () => {
    const last = { sha: 's', at: new Date(NOW).toISOString(), maxTs: '2026-12-10T03:00:00Z', pages: [] }
    expect(deployState(last, { wikiTs: '2026-12-10T03:00:00Z' }, NOW)).toBe('live')
    expect(deployState(last, { wikiTs: '2026-12-09T00:00:00Z' }, NOW + 10 * 60_000)).toBe('pending')
    expect(deployState(last, { wikiTs: '2026-12-09T00:00:00Z' }, NOW + STALE_AFTER_MS + 1)).toBe('stale')
    expect(deployState(last, null, NOW + 40 * 60_000)).toBe('stale')
  })
})

describe('syncWiki', () => {
  const two = () => {
    const index = mkIndex(['A', 'B', 'C'])
    return { index, pages: { A: pg(5, 2048), B: pg(6, 300), C: pg(1, 100, '2026-12-01T00:00:00Z') } }
  }

  it('no-change: GitHub 쓰기 0, okAt, pending 0, open []', async () => {
    const index = mkIndex(['A', 'B'])
    const w = world({ index, pages: { A: pg(1), B: pg(1) } })
    const s = await w.run()
    expect(w.writes()).toHaveLength(0)
    expect(s.okAt).toBe(new Date(NOW).toISOString())
    expect(s.pending).toBe(0)
    expect(s.err).toBeUndefined()
    expect(w.att().open).toEqual([])
    expect(JSON.parse(w.m.get('wiki:status') ?? '')).toEqual(s)
    // 변경 없는 틱: GitHub 3 + wiki 1(titles ≤50) , lastCommit 없으니 site 0
    expect(w.reqs).toHaveLength(4)
  })

  it('commit-2: revids 1회, tree 3엔트리, 본문 그대로, index 갱신, 원자적 1커밋, cap 2배', async () => {
    const { index, pages } = two()
    pages.A.text = '== A ==\nbody without trailing newline'
    const w = world({ index, pages, att: { cap: 300_000, open: [], deaths: {} }, site: { wikiTs: '2026-12-01T00:00:00Z', builtAt: 'b' } })
    const s = await w.run()
    expect(s.err).toBeUndefined()
    const content = w.reqs.filter((r) => r.url.includes('revids='))
    expect(content).toHaveLength(1)
    expect(content[0]?.url).toContain('revids=5|6')
    const [tree, commit, ref] = w.writes()
    expect(tree?.body.base_tree).toBe('tree1')
    expect(tree?.body.tree).toHaveLength(3)
    expect(tree?.body.tree[0]).toEqual({ path: 'data/raw/wiki/A.wiki', mode: '100644', type: 'blob', content: '== A ==\nbody without trailing newline' })
    expect(tree?.body.tree[1].content).toBe('text of B')
    const next = JSON.parse(tree?.body.tree[2].content)
    expect(tree?.body.tree[2].path).toBe('data/raw/wiki/index.json')
    expect(next.A).toEqual({ file: 'A.wiki', revid: 5, kb: 2, ts: pages.A.ts })
    expect(next.B).toMatchObject({ revid: 6, kb: 0 })
    expect(next.C).toEqual({ ...index.C, ts: '2026-12-01T00:00:00Z' })
    expect(tree?.body.tree[2].content).toBe(serializeIndex(next))
    expect(commit?.body.parents).toEqual(['head1'])
    expect(commit?.body.tree).toBe('tree2')
    expect(commit?.body.message.startsWith('wiki-sync: 2 pages (A, B)\n\nA 1 → 5')).toBe(true)
    expect(ref?.method).toBe('PATCH')
    expect(ref?.body).toEqual({ sha: 'commit2', force: false })
    expect(w.writes()).toHaveLength(3)
    expect(w.att()).toEqual({ cap: 600_000, open: [], deaths: {} })
    expect(s.lastCommit).toEqual({ sha: 'commit2', at: new Date(NOW).toISOString(), maxTs: pages.B.ts > pages.A.ts ? pages.B.ts : pages.A.ts, pages: ['A', 'B'] })
    expect(s.deploy).toBe('pending') // site가 maxTs보다 옛 값
  })

  it('commit-2: cap은 CAP_MAX를 넘지 않는다', async () => {
    const { index, pages } = two()
    const w = world({ index, pages })
    await w.run()
    expect(w.att().cap).toBe(CAP_MAX)
  })

  it('size-cap: 상한 초과분은 pending, 미룬 title은 index 불변', async () => {
    const index = mkIndex(['A', 'B', 'C'])
    const w = world({ index, pages: { A: pg(2, 600_000), B: pg(2, 600_000), C: pg(2, 10_000) } })
    const s = await w.run()
    expect(s.pending).toBe(2)
    const next = JSON.parse(w.writes()[0]?.body.tree.at(-1).content ?? '{}')
    expect(next.A.revid).toBe(2)
    expect(next.B).toEqual(index.B)
    expect(next.C).toEqual(index.C)
    expect(w.writes()[1]?.body.message).toContain('pending: 2 (size cap, next run)')
  })

  it('robots-consent: Disallow api.php여도 CONSENT로 통과, 항목을 지우면(철회) err robots', async () => {
    const index = mkIndex(['A'])
    const ok = world({ index, pages: { A: pg(1) }, noSeedRobots: true })
    expect((await ok.run()).err).toBeUndefined()
    expect(ok.m.get(ROBOTS_KEY)).toContain('/wiki/api.php') // robots.txt 받아 KV에 캐시

    const blocked = world({ index, pages: { A: pg(2) } })
    const consent = ROBOTS_CONSENT as { host: string; path: string; grantedAt: string }[]
    const saved = consent.splice(0) // 허락 철회 시뮬레이션
    try {
      expect((await blocked.run()).err).toBe('robots')
    } finally {
      consent.push(...saved)
    }
    expect(blocked.reqs.filter((r) => r.url.includes('api.php'))).toHaveLength(0)
    expect(blocked.writes()).toHaveLength(0)
    expect(ROBOTS_CONSENT).toHaveLength(1)
  })

  it('death-recovery: open 잔존 → cap 절반·deaths n=1, take 직후 본문 fetch 전에 open을 put', async () => {
    const { index, pages } = two()
    const w = world({ index, pages, att: { cap: CAP_MAX, open: [{ title: 'A', revid: 5 }], deaths: {} }, patch: 422 })
    await w.run()
    const iPut = w.log.indexOf('put wiki:attempts')
    expect(iPut).toBeGreaterThan(-1)
    expect(iPut).toBeLessThan(w.log.findIndex((l) => l.includes('revids=')))
    expect(w.att()).toEqual({ cap: 500_000, open: [], deaths: { A: { revid: 5, n: 1 } } })
  })

  it('death-recovery: 같은 revid 3회 → skipped, 다른 페이지는 진행. revid가 바뀌면 다시 take', async () => {
    const { index, pages } = two()
    // 시작: A가 revid 5에서 이미 2번 죽었고 이번에 또 open이 남음 → n=3
    const w = world({ index, pages, att: { cap: 400_000, open: [{ title: 'A', revid: 5 }], deaths: { A: { revid: 5, n: 2 } } } })
    const s = await w.run()
    expect(s.skipped).toEqual(['A: died 3x @5'])
    expect(s.lastCommit?.pages).toEqual(['B'])
    expect(w.att().deaths).toEqual({ A: { revid: 5, n: 3 } })
    expect(w.att().cap).toBe(400_000) // 200K로 줄었다가 커밋 성공으로 2배

    const w2 = world({ index, pages: { ...pages, A: pg(7) }, att: { cap: CAP_MAX, open: [], deaths: { A: { revid: 5, n: 3 } } } })
    expect((await w2.run()).lastCommit?.pages).toEqual(['A', 'B'])
    expect(w2.att().deaths).toEqual({})
  })

  it('death-recovery: cap은 CAP_MIN 아래로 내려가지 않는다 (잡힌 오류 후 상태로 확인)', async () => {
    const { index, pages } = two()
    const w = world({ index, pages, att: { cap: CAP_MIN, open: [{ title: 'A', revid: 5 }], deaths: {} }, patch: 422 })
    const s = await w.run()
    expect(s.err).toBe('github 422 ref')
    expect(w.att().cap).toBe(CAP_MIN)
    expect(w.att().deaths).toEqual({ A: { revid: 5, n: 1 } })
    expect(w.att().open).toEqual([])
  })

  it('death-recovery: 직전 사망 + 이번 GitHub 502여도 사망 기록·cap 절반이 남는다', async () => {
    const { index, pages } = two()
    const w = world({ index, pages, att: { cap: CAP_MAX, open: [{ title: 'A', revid: 5 }], deaths: {} }, github: 502 })
    const s = await w.run()
    expect(s.err).toBe('github 502 ref')
    expect(w.att()).toEqual({ cap: 500_000, open: [], deaths: { A: { revid: 5, n: 1 } } })
    expect(s.cap).toBe(500_000)
  })

  it('caught-error: PATCH 422 → err, open [], cap·deaths 불변, throw 없음', async () => {
    const { index, pages } = two()
    const seed = { cap: 700_000, open: [], deaths: { X: { revid: 9, n: 1 } } }
    const w = world({ index, pages, att: seed, patch: 422 })
    const s = await w.run()
    expect(s.err).toBe('github 422 ref')
    expect(s.lastCommit).toBeUndefined()
    expect(w.att()).toEqual(seed)
    expect(w.log).toContain('put wiki:attempts') // open이 한번 put됐다가
    expect(JSON.parse(w.m.get('wiki:attempts') ?? '').open).toEqual([]) // 정리됐다
  })

  it('wiki-blocked: api.php 403 → err wiki 403, GitHub 쓰기 0', async () => {
    const w = world({ index: mkIndex(['A']), pages: {}, wiki: 403 })
    const s = await w.run()
    expect(s.err).toBe('wiki 403')
    expect(w.writes()).toHaveLength(0)
  })

  it('wiki 200 + {error}(레이트리밋 등)는 변경 없음이 아니라 wiki parse 오류, okAt 갱신 안 함', async () => {
    const w = world({ index: mkIndex(['A']), pages: {}, wikiBody: { error: { code: 'ratelimited' } } })
    const s = await w.run()
    expect(s.err).toBe('wiki parse')
    expect(s.okAt).toBeUndefined()
    expect(w.writes()).toHaveLength(0)
  })

  it('3xx는 따라가지 않고 오류(redirect:manual)', async () => {
    const w = world({ index: mkIndex(['A']), pages: { A: pg(2) }, wiki: 301 })
    const s = await w.run()
    expect(s.err).toBe('wiki 301')
    expect(w.writes()).toHaveLength(0)
    const g = world({ index: mkIndex(['A']), pages: {}, github: 302 })
    expect((await g.run()).err).toBe('github 302 ref')
    for (const r of [...w.reqs, ...g.reqs].filter((r) => /wiki\.fractalaudio|api\.github/.test(r.url))) expect(r.redirect).toBe('manual')
  })

  it('github 401: err github 401 ref', async () => {
    const w = world({ index: mkIndex(['A']), pages: {}, github: 401 })
    expect((await w.run()).err).toBe('github 401 ref')
  })

  it('deploy-state: 반영됨 live, 10분 pending, 40분 stale, site 실패면 유지·err 없음', async () => {
    const { index, pages } = two()
    const maxTs = pages.B.ts > pages.A.ts ? pages.B.ts : pages.A.ts
    const w = world({ index, pages, site: { wikiTs: maxTs, builtAt: 'b', orphans: 2 } })
    const s = await w.run()
    expect(s.deploy).toBe('live')
    expect(s.site).toEqual({ wikiTs: maxTs, builtAt: 'b', orphans: 2 })

    // 다음 틱: 변경 없음, 커밋 10분 뒤 사이트가 아직 옛 값
    const status = (deploy?: 'live', at = NOW): WikiSyncStatus => ({
      v: 1, checkedAt: 'x', cap: CAP_MAX, pending: 0, deploy,
      lastCommit: { sha: 's', at: new Date(at).toISOString(), maxTs, pages: ['A'] },
    })
    const idx = mkIndex(['A'], 1)
    const tick = async (site: Opts['site'], later: number, prevDeploy?: 'live') => {
      const t = world({ index: idx, pages: { A: pg(1) }, site })
      t.m.set('wiki:status', JSON.stringify(status(prevDeploy)))
      return t.run({ now: NOW + later })
    }
    expect((await tick({ wikiTs: '2026-01-01T00:00:00Z', builtAt: 'b' }, 10 * 60_000)).deploy).toBe('pending')
    expect((await tick({ wikiTs: '2026-01-01T00:00:00Z', builtAt: 'b' }, 40 * 60_000)).deploy).toBe('stale')
    const failed = await tick('fail', 40 * 60_000, 'live')
    expect(failed.deploy).toBe('live')
    expect(failed.err).toBeUndefined()
  })

  it('skip: missing 1 + redirect 1 + 정상 1 → 정상만 커밋', async () => {
    const index = mkIndex(['Gone', 'Redir', 'Ok'])
    const w = world({ index, pages: { Gone: { ...pg(1), missing: true }, Redir: { ...pg(3), text: '#redirect [[Ok]]' }, Ok: pg(4) } })
    const s = await w.run()
    expect(s.lastCommit?.pages).toEqual(['Ok'])
    expect(w.writes()[0]?.body.tree).toHaveLength(2)
    expect(s.skipped?.sort()).toEqual(['Gone: missing', 'Redir: redirect'])
    expect(s.err).toBeUndefined()
    expect(w.att().open).toEqual([])
  })

  it('no-token: fetch 0, err no token', async () => {
    const w = world({ index: mkIndex(['A']), pages: {}, token: null })
    const s = await w.run()
    expect(w.reqs).toHaveLength(0)
    expect(s.err).toBe('no token')
  })

  it('token-hygiene: 실패·성공 모든 경로에서 status·KV·console에 토큰이 없다', async () => {
    const spies = (['log', 'error', 'warn', 'info'] as const).map((k) => vi.spyOn(console, k).mockImplementation(() => {}))
    const { index, pages } = two()
    const cases: Opts[] = [
      { index, pages },
      { index, pages, patch: 422 },
      { index, pages, github: 401 },
      { index, pages, wiki: 403 },
      { index, pages, token: null },
    ]
    for (const c of cases) {
      const w = world(c)
      const s = await w.run()
      expect(JSON.stringify(s)).not.toContain('SECRET')
      for (const v of w.m.values()) expect(v).not.toContain('SECRET')
    }
    expect(JSON.stringify(spies.flatMap((s) => s.mock.calls))).not.toContain('SECRET')
  })

  it('gap-ua: 위키 요청 사이 sleep(5000), 위키 UA 고정, GitHub는 Bearer + UA', async () => {
    const { index, pages } = two()
    const w = world({ index, pages, noSeedRobots: true }) // robots + live + content = 위키 3회
    await w.run()
    expect(w.sleeps).toEqual([5000, 5000])
    const wikiReqs = w.reqs.filter((r) => r.url.includes('wiki.fractalaudio.com'))
    expect(wikiReqs).toHaveLength(3)
    for (const r of wikiReqs) expect(r.headers['user-agent']).toBe(WIKI_UA)
    expect(WIKI_UA).toBe('fractdoc-wiki-sync/1.0 (+https://www.fractdoc.com)')
    const gh = w.reqs.filter((r) => r.url.includes('api.github.com'))
    expect(gh.length).toBeGreaterThan(0)
    for (const r of gh) {
      expect(r.headers.authorization).toBe(`Bearer ${TOKEN}`)
      expect(r.headers['user-agent']).toBe('fractdoc-wiki-sync')
    }
    expect(w.reqs.find((r) => r.url.includes('contents/'))?.headers.accept).toBe('application/vnd.github.raw+json')
  })

  it('titles는 50개씩 배치로 조회한다', async () => {
    const titles = Array.from({ length: 120 }, (_, i) => `P ${i}`)
    const index = mkIndex(titles)
    const w = world({ index, pages: Object.fromEntries(titles.map((t) => [t, pg(1)])) })
    await w.run()
    const live = w.reqs.filter((r) => r.url.includes('titles='))
    expect(live).toHaveLength(3)
    expect(w.sleeps).toEqual([5000, 5000])
    expect(live[0]?.url).toContain('P%200|P%201|')
  })

  it('WIKI_CRON은 wrangler.toml crons와 같다', () => {
    const toml = readFileSync(fileURLToPath(new URL('../wrangler.toml', import.meta.url)), 'utf8')
    expect(toml).toContain(`"${WIKI_CRON}"`)
  })
})

// 1회 전체 수집: robots 확인 → 소스 19개를 2초 간격으로 순차 요청 → 상태 파일 갱신 → public/feed.json 생성.
import { archiveFeed } from './archive.ts'
import { excerptOfThread, isAllowed, parseForumList, parseForumRss, parseRobots } from './parse.ts'
import {
  buildFeed,
  FORUM_HOST,
  isRelease,
  type Job,
  JOBS,
  mergeReleases,
  OK_REFRESH_MS,
  ROBOTS_TTL_MS,
  toRelease,
} from './rules.ts'
import { emptyCache, pendingItems, type TranslateFetch, translateFeed } from './translate.ts'
import type { NewsFeed, NewsItem, RobotsState, SourceState, TranslationCache } from './types.ts'

export const UA = 'fractdoc-news/1.0 (+https://github.com/mo-zza/fractdoc-news)'
export const REQUEST_GAP_MS = 2000
/** robots Crawl-delay */
const THREAD_GAP_MS = 5000
const THREAD_MAX = 10
const FETCH_TIMEOUT_MS = 8000
const ROBOTS_RETRY_MS = 3_600_000

type FetchFn = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<Response>
const defaultFetch: FetchFn = (url, init) => fetch(url, init)
const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** 파일 상태 저장소(운영) 또는 인메모리(테스트) */
export interface Store {
  readSource(id: string): Promise<SourceState | undefined>
  writeSource(id: string, s: SourceState): Promise<void>
  /** 모아 둔 소스 상태를 저장한다(KV는 실행당 1회). 변경 없으면 no-op */
  flush(): Promise<void>
  readRobots(host: string): Promise<RobotsState | undefined>
  writeRobots(host: string, r: RobotsState): Promise<void>
  readTranslations(): Promise<TranslationCache | undefined>
  writeTranslations(c: TranslationCache): Promise<void>
  readFeed(): Promise<string | undefined>
  writeFeed(text: string): Promise<void>
  /** name = 'index' | `${m}:w${n}` | `${m}:ids` (src/archive.ts) */
  readArchive(name: string): Promise<string | undefined>
  writeArchive(name: string, text: string): Promise<void>
  /** 캐시 워밍을 마친 사이트 builtAt (src/warm.ts) */
  readWarm(): Promise<string | undefined>
  writeWarm(builtAt: string): Promise<void>
  /** 마지막 수집 실행 시각 ISO (성공·예외 무관, 정체 알림용) */
  readRunAt(): Promise<string | undefined>
  writeRunAt(iso: string): Promise<void>
}

export interface RunOptions {
  now?: number
  fetchFn?: FetchFn
  sleep?: (ms: number) => Promise<void>
  gapMs?: number
  /** 번역 API 키. 없으면 process.env.ANTHROPIC_API_KEY. 둘 다 없으면 캐시만 적용 */
  apiKey?: string
  /** 번역 API 호출용 fetch (테스트 주입) */
  translateFetchFn?: TranslateFetch
}

export interface SourceResult {
  id: string
  outcome: 'updated' | 'unchanged' | 'failed'
  err?: string
}

export interface RunResult {
  feed: NewsFeed
  feedChanged: boolean
  requests: number
  results: SourceResult[]
}

function parseJob(job: Job, body: string, excerpts: Map<string, string>): NewsItem[] {
  const forum = job.forum
  switch (job.kind) {
    case 'list':
      return parseForumList(body, forum as NonNullable<typeof forum>)
    default:
      return parseForumRss(body, forum, excerpts)
  }
}

/** 이전 상태와 같은 내용이면 true. okAt은 OK_REFRESH_MS 안이면 무시한다 */
function sameState(prev: SourceState | undefined, next: SourceState, now: number): boolean {
  if (!prev) return false
  const strip = ({ okAt: _o, ...r }: SourceState) => JSON.stringify(r)
  if (strip(prev) !== strip(next)) return false
  return now - Date.parse(prev.okAt ?? '') < OK_REFRESH_MS
}

/** 시각(generatedAt)과 점수(시간 감쇠로 매번 달라짐)를 뺀 비교용 문자열 */
function feedFingerprint(f: NewsFeed): string {
  return JSON.stringify({ ...f, generatedAt: '' })
}

function sameFeed(prevText: string | undefined, next: NewsFeed): boolean {
  if (!prevText) return false
  try {
    return feedFingerprint(JSON.parse(prevText) as NewsFeed) === feedFingerprint(next)
  } catch {
    return false
  }
}

/** robots.txt를 받아 저장한다. 이전 값 없이 5xx·네트워크 실패면 fail-closed(전체 불허) */
export async function refreshRobots(
  store: Store,
  host: string,
  now: number,
  get: (url: string) => Promise<Response>,
): Promise<RobotsState> {
  const prev = await store.readRobots(host)
  let next: RobotsState
  try {
    const res = await get(`https://${host}/robots.txt`)
    if (res.status === 200)
      next = { at: new Date(now).toISOString(), disallow: parseRobots(await res.text()) }
    else if (res.status >= 400 && res.status < 500)
      next = { at: new Date(now).toISOString(), disallow: [] }
    else throw new Error(`robots ${res.status}`)
  } catch {
    // 실패하면 1시간 뒤 다시 시도한다. 이전 값이 없으면 확인 전까지 전체 불허(fail-closed)
    next = {
      at: new Date(now - ROBOTS_TTL_MS + ROBOTS_RETRY_MS).toISOString(),
      disallow: prev?.disallow ?? ['/'],
    }
  }
  await store.writeRobots(host, next)
  return next
}

/** 소스 19개를 한 번씩 수집해 피드를 만든다. 요청은 순차, 요청 사이 gapMs 대기 */
export async function runAll(store: Store, opts: RunOptions = {}): Promise<RunResult> {
  try {
    return await collectAll(store, opts)
  } finally {
    await store.flush() // 예외가 나도 모인 소스 상태는 저장. flush 자체 예외는 전파
    await store.writeRunAt(new Date(opts.now ?? Date.now()).toISOString()) // 심장박동(src/worker.ts checkStale)
  }
}

async function collectAll(store: Store, opts: RunOptions): Promise<RunResult> {
  const now = opts.now ?? Date.now()
  const nowIso = new Date(now).toISOString()
  const fetchFn = opts.fetchFn ?? defaultFetch
  const sleep = opts.sleep ?? defaultSleep
  const gapMs = opts.gapMs ?? REQUEST_GAP_MS

  let requests = 0
  const get = async (url: string, gap = gapMs) => {
    if (requests++ > 0) await sleep(gap)
    return fetchFn(url, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
  }

  let robots = await store.readRobots(FORUM_HOST)
  if (!robots || now - Date.parse(robots.at) > ROBOTS_TTL_MS)
    robots = await refreshRobots(store, FORUM_HOST, now, get)

  const states: Record<string, SourceState | undefined> = {}
  const results: SourceResult[] = []
  const excerpts = new Map<string, string>() // 번역 맥락 전용. 저장·로그 금지

  for (const job of JOBS) {
    const prev = await store.readSource(job.id)
    states[job.id] = prev

    const fail = async (err: string) => {
      // 이미 같은 사유로 실패 중이면 다시 쓰지 않는다. rows는 마지막 성공본 그대로 둔다
      const failing = prev?.err === err && (prev.errAt ?? '') > (prev.okAt ?? '')
      if (!failing) {
        const failed: SourceState = { ...(prev ?? { rows: [], raw: 0 }), err, errAt: nowIso }
        await store.writeSource(job.id, failed)
        states[job.id] = failed
      }
      results.push({ id: job.id, outcome: 'failed', err })
    }

    if (!isAllowed(robots.disallow, new URL(job.url).pathname)) {
      await fail('robots')
      continue
    }

    let parsed: NewsItem[]
    try {
      const res = await get(job.url)
      if (res.status !== 200) {
        await fail(`http ${res.status}`)
        continue
      }
      parsed = parseJob(job, await res.text(), excerpts)
    } catch (e) {
      await fail(e instanceof Error ? e.message.slice(0, 120) : 'fetch')
      continue
    }
    if (parsed.length === 0) {
      await fail('empty')
      continue
    }

    const next: SourceState = { rows: [], raw: parsed.length, okAt: nowIso }
    if (job.kind === 'rel') {
      next.rows = mergeReleases(
        prev?.rows ?? [],
        parsed.filter(isRelease).map((r) => toRelease(r, job)),
        now,
      )
      if (next.rows.length === 0)
        next.probe = parsed.slice(0, 5).map((r) => `${r.title} — ${r.author ?? '?'}`)
    } else {
      next.rows = parsed
    }

    if (sameState(prev, next, now)) {
      results.push({ id: job.id, outcome: 'unchanged' })
      continue
    }
    await store.writeSource(job.id, next)
    states[job.id] = next
    results.push({ id: job.id, outcome: 'updated' })
  }

  const built = buildFeed(states, now)
  const cache = (await store.readTranslations()) ?? emptyCache()
  const before = JSON.stringify(cache)
  const apiKey = opts.apiKey ?? process.env.ANTHROPIC_API_KEY
  if (apiKey) {
    // RSS 발췌가 없는 번역 대상(주로 화제)만 스레드 첫 글을 받는다. 상한 초과분은 다음 run
    const need = pendingItems(built, cache).filter((it) => !excerpts.has(it.id))
    let fetched = 0
    let failed = 0
    for (const it of need) {
      if (fetched >= THREAD_MAX) break
      let u: URL
      try {
        u = new URL(it.url)
      } catch {
        continue
      }
      // 포럼 호스트 밖 링크는 받지 않는다
      if (u.host !== FORUM_HOST || !isAllowed(robots.disallow, u.pathname)) continue
      fetched++
      try {
        const res = await get(it.url, THREAD_GAP_MS)
        const ex = res.status === 200 ? excerptOfThread(await res.text()) : undefined
        if (ex) excerpts.set(it.id, ex)
        else failed++
      } catch {
        failed++
      }
    }
    if (fetched > 0) console.log(`threads: fetched ${fetched}, no excerpt ${failed}`)
  }
  const feed = await translateFeed(built, {
    apiKey,
    cache,
    excerpts,
    fetchFn: opts.translateFetchFn,
    now,
  })
  if (JSON.stringify(cache) !== before) await store.writeTranslations(cache)
  const feedChanged = !sameFeed(await store.readFeed(), feed)
  if (feedChanged) await store.writeFeed(`${JSON.stringify(feed, null, 2)}\n`)
  // writeFeed 뒤: 아카이브가 실패해도 피드는 이미 저장됐고, 다음 run에서 같은 피드로 다시 병합해 회복된다(쓰기는 바뀐 문자열만)
  await archiveFeed(store, feed).catch((e) => console.log(`archive: ${e instanceof Error ? e.message.slice(0, 120) : 'error'}`))
  return { feed, feedChanged, requests, results }
}

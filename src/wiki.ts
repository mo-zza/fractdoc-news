// 위키 → GitHub 자동 동기화 (설계서 §18). cron WIKI_CRON이 api.php revid를 조회해
// mo-zza/fractdoc main의 data/raw/wiki/에 원자적 1커밋을 만든다. 재생성·배포는 Vercel 빌드 몫이다.
import { isAllowed } from './parse.ts'
import { refreshRobots } from './run.ts'
import { ROBOTS_TTL_MS } from './rules.ts'
import { type KV, kvStore } from './store.ts'
import type { Env } from './worker.ts'

export const WIKI_CRON = '15 */3 * * *' // wrangler.toml crons와 같은 문자열(테스트로 대조)
export const WIKI_HOST = 'wiki.fractalaudio.com'
export const REPO = 'mo-zza/fractdoc' // 설정화하지 않는다(값이 하나)
export const SITE_BUILD_URL = 'https://www.fractdoc.com/build.json'
export const CAP_MAX = 1_000_000 // 틱당 본문 바이트 상한(자가 조절 범위)
export const CAP_MIN = 100_000
export const WIKI_GAP_MS = 5000 // robots Crawl-delay 5 준수
export const MAX_DEATHS = 3
export const STALE_AFTER_MS = 30 * 60_000 // 커밋 후 30분 지나도 미반영 → stale
// 대표 포럼 닉은 나중에 이 상수 1곳에만 추가한다
export const WIKI_UA = 'fractdoc-wiki-sync/1.0 (+https://www.fractdoc.com)'
const GITHUB_UA = 'fractdoc-wiki-sync'
const WIKI_PATH = '/wiki/api.php'
const TIMEOUT_MS = 15_000
const BATCH = 50 // api.php 비봇 한도: titles 50개/요청

/** robots 예외. wiki maintainer(포럼 닉 Yek)가 2026-12-10 Fractdoc 운영자에게 봇 접근을 허락했다.
 *  이 한 쌍만 통과한다. Crawl-delay는 그대로 지킨다. 허락이 철회되면 이 항목을 지운다. */
export const ROBOTS_CONSENT: readonly { host: string; path: string; grantedAt: string }[] = [
  { host: WIKI_HOST, path: WIKI_PATH, grantedAt: '2026-12-10' },
]

export interface IndexEntry {
  file: string
  revid: number
  kb: number
  ts?: string /* 그 revid의 timestamp */
}
export type WikiIndex = Record<string /* 위키 title */, IndexEntry>
export interface LiveRev {
  revid: number
  size: number
  ts: string
  missing?: true
}

/** KV wiki:attempts — 실행이 죽어도 남는 시도 표식 */
export interface WikiAttempts {
  cap: number
  open: { title: string; revid: number }[] // 이번 실행이 잡고 있는 title@revid (정상 종료 시 [])
  deaths: Record<string, { revid: number; n: number }> // 그 revid에서 죽은 횟수
}

export interface WikiSyncStatus {
  v: 1
  checkedAt: string
  okAt?: string // 오류 없이 끝난 마지막 틱(변경 없음 포함)
  cap: number
  lastCommit?: { sha: string; at: string; maxTs: string; pages: string[] }
  deploy?: 'live' | 'pending' | 'stale'
  site?: { wikiTs: string; builtAt: string; orphans?: number } // /build.json 그대로(orphans = i18n 고아 키 수)
  pending: number // 상한으로 미룬 변경 페이지 수
  skipped?: string[] // 'title: missing' | 'title: redirect' | 'title: died 3x @<revid>'
  err?: string // 단계·상태코드만. 토큰·응답 본문 금지
  errAt?: string
}

export type FetchFn = (
  url: string,
  init: { method?: string; headers: Record<string, string>; body?: string; signal: AbortSignal; redirect?: 'manual' },
) => Promise<Response>

/** isAllowed ∨ CONSENT 정확 일치. 접두·다른 호스트는 통과하지 않는다 */
export function allowed(disallow: string[], host: string, path: string): boolean {
  return isAllowed(disallow, path) || ROBOTS_CONSENT.some((c) => c.host === host && c.path === path)
}

/** 바뀐 페이지를 index 순서로 cap까지 take (최소 1개). 3회 사망한 revid는 건너뛴다 */
export function planSync(
  index: WikiIndex,
  live: Record<string, LiveRev>,
  att: WikiAttempts,
): { take: string[]; pending: number; skipped: string[] } {
  const skipped: string[] = []
  const changed: string[] = []
  for (const [title, entry] of Object.entries(index)) {
    const l = live[title]
    if (!l) continue
    if (l.missing) skipped.push(`${title}: missing`)
    else if (l.revid === entry.revid) continue
    else if ((att.deaths[title]?.n ?? 0) >= MAX_DEATHS && att.deaths[title]?.revid === l.revid)
      skipped.push(`${title}: died ${MAX_DEATHS}x @${l.revid}`)
    else changed.push(title)
  }
  const take: string[] = []
  let sum = 0
  for (const t of changed) {
    const size = live[t]?.size ?? 0
    if (take.length > 0 && sum + size > att.cap) break
    take.push(t)
    sum += size
  }
  return { take, pending: changed.length - take.length, skipped }
}

/** take한 title은 revid·kb·ts를 새 값으로, 나머지는 ts가 없고 revid가 같을 때만 ts를 채운다 */
export function nextIndex(index: WikiIndex, live: Record<string, LiveRev>, take: string[]): WikiIndex {
  const out: WikiIndex = {}
  for (const [title, e] of Object.entries(index)) {
    const l = live[title]
    if (l && take.includes(title)) out[title] = { file: e.file, revid: l.revid, kb: Math.round(l.size / 1024), ts: l.ts }
    else if (l && !e.ts && l.revid === e.revid && l.ts) out[title] = { ...e, ts: l.ts }
    else out[title] = e
  }
  return out
}

/** 현재 파일 바이트 재현(들여쓰기 없음, 끝 개행 없음) */
export const serializeIndex = (i: WikiIndex) => JSON.stringify(i, null, 1).replace(/^ +/gm, '')

export function commitMessage(
  changes: { title: string; from: number; to: number; ts: string }[],
  pending: number,
): string {
  const head = (list: string) => `wiki-sync: ${changes.length} pages (${list})`
  let subject = head(changes.map((c) => c.title).join(', '))
  if (subject.length > 72) {
    const shown: string[] = []
    for (const c of changes) {
      const next = head(`${[...shown, c.title].join(', ')} … +${changes.length - shown.length - 1}`)
      if (shown.length > 0 && next.length > 72) break
      shown.push(c.title)
    }
    subject = head(`${shown.join(', ')} … +${changes.length - shown.length}`)
  }
  const lines = changes.map((c) => `${c.title} ${c.from} → ${c.to} (${c.ts})`)
  if (pending > 0) lines.push('', `pending: ${pending} (size cap, next run)`)
  return `${subject}\n\n${lines.join('\n')}`
}

export function deployState(
  last: WikiSyncStatus['lastCommit'],
  site: { wikiTs: string } | null,
  now: number,
): 'live' | 'pending' | 'stale' {
  if (!last) return 'live'
  if (site && Date.parse(site.wikiTs) >= Date.parse(last.maxTs)) return 'live'
  return now - Date.parse(last.at) < STALE_AFTER_MS ? 'pending' : 'stale'
}

/** 단계·상태코드만 담는다. 이 메시지가 그대로 status.err가 된다 */
class SyncErr extends Error {}

interface ApiPage {
  title: string
  missing?: boolean
  invalid?: boolean
  revisions?: { revid: number; timestamp: string; size: number; slots?: { main?: { content?: string } } }[]
}
interface ApiResult {
  query?: { normalized?: { from: string; to: string }[]; pages?: ApiPage[] }
}

const readJson = async <T>(kv: KV, key: string): Promise<T | undefined> => {
  const text = await kv.get(key)
  if (!text) return undefined
  try {
    return JSON.parse(text) as T
  } catch {
    return undefined
  }
}

export async function syncWiki(
  env: Env,
  deps: { fetchFn?: FetchFn; sleep?: (ms: number) => Promise<void>; now?: number } = {},
): Promise<WikiSyncStatus> {
  const fetchFn: FetchFn = deps.fetchFn ?? ((u, i) => fetch(u, i))
  const sleep = deps.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)))
  const now = deps.now ?? Date.now()
  const nowIso = new Date(now).toISOString()
  const kv = env.NEWS
  const token = env.GITHUB_TOKEN

  const prev = await readJson<WikiSyncStatus>(kv, 'wiki:status')
  const att = (await readJson<WikiAttempts>(kv, 'wiki:attempts')) ?? { cap: CAP_MAX, open: [], deaths: {} }
  let savedAtt = JSON.stringify(att)
  const saveAtt = async () => {
    const s = JSON.stringify(att)
    if (s === savedAtt) return
    await kv.put('wiki:attempts', s)
    savedAtt = s
  }
  const status: WikiSyncStatus = {
    v: 1,
    checkedAt: nowIso,
    okAt: prev?.okAt,
    cap: att.cap,
    lastCommit: prev?.lastCommit,
    deploy: prev?.deploy,
    site: prev?.site,
    pending: 0,
  }

  // 위키 요청 사이 Crawl-delay. robots.txt도 위키 요청이다
  let wikiCalls = 0
  const wikiGet = async (url: string) => {
    if (wikiCalls++ > 0) await sleep(WIKI_GAP_MS)
    // redirect:'manual' = 3xx는 따라가지 않고 오류. CONSENT 정확 일치가 리다이렉트로 우회되지 않게 한다
    return fetchFn(url, { headers: { 'user-agent': WIKI_UA }, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'manual' })
  }
  const api = async (query: string): Promise<ApiResult> => {
    let res: Response
    try {
      res = await wikiGet(`https://${WIKI_HOST}${WIKI_PATH}?action=query&format=json&formatversion=2&${query}`)
    } catch {
      throw new SyncErr('wiki net')
    }
    if (!res.ok) throw new SyncErr(`wiki ${res.status}`)
    let out: ApiResult | undefined
    try {
      out = (await res.json()) as ApiResult
    } catch {}
    // 200 + {error:…}(레이트리밋 등)를 변경 없음으로 보면 안 된다
    if (!out?.query) throw new SyncErr('wiki parse')
    return out
  }
  const gh = async (stage: string, path: string, init: { method?: string; body?: unknown; raw?: boolean } = {}) => {
    let res: Response
    try {
      res = await fetchFn(`https://api.github.com/repos/${REPO}/${path}`, {
        method: init.method,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        headers: {
          authorization: `Bearer ${token}`,
          accept: init.raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          'user-agent': GITHUB_UA,
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'manual',
      })
    } catch {
      throw new SyncErr(`github net ${stage}`)
    }
    if (!res.ok) throw new SyncErr(`github ${res.status} ${stage}`)
    return res
  }
  const ghJson = async (stage: string, path: string, init?: { method?: string; body?: unknown }) =>
    (await (await gh(stage, path, init)).json()) as { sha: string; object: { sha: string }; tree: { sha: string } }

  const tick = async () => {
    // 자가 회복(⓪): 직전 실행이 죽었다(open이 남았다). 네트워크 호출 전에 등록·저장해, 이번 틱이 실패해도 기록이 남는다
    if (att.open.length) {
      for (const { title, revid } of att.open) {
        const d = att.deaths[title]
        att.deaths[title] = { revid, n: d?.revid === revid ? d.n + 1 : 1 }
      }
      att.cap = Math.max(CAP_MIN, Math.floor(att.cap / 2))
      att.open = []
      await saveAtt()
    }
    // ① GitHub: head, index.json
    const head = (await ghJson('ref', 'git/ref/heads/main')).object.sha
    const baseTree = (await ghJson('commit', `git/commits/${head}`)).tree.sha
    let index: WikiIndex
    try {
      index = JSON.parse(await (await gh('index', `contents/data/raw/wiki/index.json?ref=${head}`, { raw: true })).text())
    } catch (e) {
      throw e instanceof SyncErr ? e : new SyncErr('github parse index')
    }
    // ② robots (KV 7일)
    const store = kvStore(kv)
    let robots = await store.readRobots(WIKI_HOST)
    if (!robots || now - Date.parse(robots.at) > ROBOTS_TTL_MS)
      robots = await refreshRobots(store, WIKI_HOST, now, wikiGet)
    if (!allowed(robots.disallow, WIKI_HOST, WIKI_PATH)) throw new SyncErr('robots')
    // ③ 위키 revid 조회
    const titles = Object.keys(index)
    const live: Record<string, LiveRev> = {}
    for (let i = 0; i < titles.length; i += BATCH) {
      const q = (await api(`prop=revisions&rvprop=ids|timestamp|size&titles=${titles.slice(i, i + BATCH).map(encodeURIComponent).join('|')}`)).query
      const orig = new Map((q?.normalized ?? []).map((n) => [n.to, n.from]))
      for (const p of q?.pages ?? []) {
        const title = orig.get(p.title) ?? p.title
        const r = p.revisions?.[0]
        if (p.missing || p.invalid || !r) live[title] = { revid: 0, size: 0, ts: '', missing: true }
        else live[title] = { revid: r.revid, size: r.size, ts: r.timestamp }
      }
    }
    // ④ plan. ④' 위험 작업(본문 fetch·직렬화) 전에 표식을 남긴다
    const plan = planSync(index, live, att)
    status.pending = plan.pending
    const skipped = plan.skipped
    if (plan.take.length === 0) {
      await saveAtt()
      return skipped
    }
    att.open = plan.take.map((title) => ({ title, revid: live[title]?.revid ?? 0 }))
    await saveAtt()
    // ⑤ 본문 1회
    const byRevid = new Map(plan.take.map((t) => [live[t]?.revid, t]))
    const q = (await api(`prop=revisions&rvprop=ids|content&rvslots=main&revids=${[...byRevid.keys()].join('|')}`)).query
    const bodies = new Map<string, string>()
    for (const p of q?.pages ?? []) {
      const r = p.revisions?.[0]
      const t = r && byRevid.get(r.revid)
      const text = r?.slots?.main?.content
      if (!t || text === undefined) continue
      // ponytail: 리다이렉트는 index에 없어 매 틱 다시 받는다. 문제되면 index에 표식을 둔다
      if (/^#REDIRECT/i.test(text)) skipped.push(`${t}: redirect`)
      else bodies.set(t, text)
    }
    const done = plan.take.filter((t) => bodies.has(t))
    if (done.length === 0) {
      att.open = []
      await saveAtt()
      return skipped
    }
    // ⑥ tree → commit → ref (force:false)
    const next = nextIndex(index, live, done)
    const message = commitMessage(
      done.map((t) => ({ title: t, from: index[t]?.revid ?? 0, to: live[t]?.revid ?? 0, ts: live[t]?.ts ?? '' })),
      plan.pending,
    )
    const entries = done.map((t) => ({
      path: `data/raw/wiki/${index[t]?.file}`,
      mode: '100644',
      type: 'blob',
      content: bodies.get(t),
    }))
    entries.push({ path: 'data/raw/wiki/index.json', mode: '100644', type: 'blob', content: serializeIndex(next) })
    const tree = await ghJson('tree', 'git/trees', { method: 'POST', body: { base_tree: baseTree, tree: entries } })
    const commit = await ghJson('commit', 'git/commits', { method: 'POST', body: { message, tree: tree.sha, parents: [head] } })
    await ghJson('ref', 'git/refs/heads/main', { method: 'PATCH', body: { sha: commit.sha, force: false } })
    // ⑧ 정상 커밋: 표식 정리, cap 회복
    att.open = []
    for (const t of done) delete att.deaths[t]
    att.cap = Math.min(CAP_MAX, att.cap * 2)
    await saveAtt()
    status.lastCommit = {
      sha: commit.sha,
      at: nowIso,
      maxTs: Object.values(next).reduce((m, e) => (e.ts && e.ts > m ? e.ts : m), ''),
      pages: done,
    }
    status.deploy = 'pending'
    return skipped
  }

  try {
    if (!token) throw new SyncErr('no token')
    const skipped = await tick()
    if (skipped.length) status.skipped = skipped
    status.okAt = nowIso
  } catch (e) {
    status.err = e instanceof SyncErr ? e.message : 'internal' // 메시지는 쓰지 않는다(토큰·본문 유출 방지)
    status.errAt = nowIso
    if (att.open.length) {
      att.open = [] // 잡힌 오류는 페이지 탓이 아니다. cap·deaths는 그대로
      await saveAtt().catch(() => {})
    }
  }
  status.cap = att.cap

  // ⑦ 배포 반영 확인. 실패는 deploy를 갱신하지 않을 뿐 err로 남기지 않는다
  if (token && status.lastCommit) {
    try {
      const res = await fetchFn(`${SITE_BUILD_URL}?t=${now}`, {
        headers: { 'user-agent': GITHUB_UA },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      const s = res.ok ? ((await res.json()) as { wikiTs?: unknown; builtAt?: unknown; orphans?: unknown }) : undefined
      if (typeof s?.wikiTs === 'string' && typeof s.builtAt === 'string') {
        status.site = { wikiTs: s.wikiTs, builtAt: s.builtAt, ...(typeof s.orphans === 'number' ? { orphans: s.orphans } : {}) }
        status.deploy = deployState(status.lastCommit, status.site, now)
      }
    } catch {}
  }

  await kv.put('wiki:status', JSON.stringify(status))
  return status
}

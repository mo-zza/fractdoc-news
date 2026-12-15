import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { Store } from '../src/run.ts'
import type { RobotsState, SourceState, TranslationCache } from '../src/types.ts'

// 로컬에 키가 있어도 테스트가 실제 번역 API를 부르지 않게 한다
delete process.env.ANTHROPIC_API_KEY

export const fx = (name: string) =>
  readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8')

/** 쓰기 횟수를 세는 인메모리 저장소 */
export function memoryStore() {
  const sources = new Map<string, SourceState>()
  const robots = new Map<string, RobotsState>()
  const archive = new Map<string, string>()
  let feed: string | undefined
  let warm: string | undefined
  let runAt: string | undefined
  let translations: TranslationCache | undefined
  const store: Store & {
    writes: number
    flushes: number
    runAts: string[]
    sources: Map<string, SourceState>
    robots: Map<string, RobotsState>
    feed: () => string | undefined
    translations: () => TranslationCache | undefined
    archive: Map<string, string>
  } = {
    writes: 0,
    flushes: 0,
    runAts: [],
    async readRunAt() {
      return runAt
    },
    async writeRunAt(t) {
      runAt = t
      store.runAts.push(t)
    },
    async flush() {
      store.flushes++
    },
    sources,
    robots,
    feed: () => feed,
    translations: () => translations,
    archive,
    async readArchive(name) {
      return archive.get(name)
    },
    async writeArchive(name, text) {
      store.writes++
      archive.set(name, text)
    },
    async readTranslations() {
      return translations && structuredClone(translations)
    },
    async writeTranslations(c) {
      store.writes++
      translations = c
    },
    async readSource(id) {
      return sources.get(id)
    },
    async writeSource(id, s) {
      store.writes++
      sources.set(id, s)
    },
    async readRobots(host) {
      return robots.get(host)
    },
    async writeRobots(host, r) {
      store.writes++
      robots.set(host, r)
    },
    async readWarm() {
      return warm
    },
    async writeWarm(t) {
      store.writes++
      warm = t
    },
    async readFeed() {
      return feed
    },
    async writeFeed(text) {
      store.writes++
      feed = text
    },
  }
  return store
}

type Init = { headers: Record<string, string>; signal: AbortSignal }
export type Reply = { status?: number; body?: string }

/** url → 응답. 요청 URL과 UA를 기록한다 */
export function fakeFetch(route: (url: string) => Reply | undefined) {
  const calls: string[] = []
  const agents: string[] = []
  const fn = async (url: string, init: Init) => {
    calls.push(url)
    agents.push(init.headers['user-agent'] ?? '')
    const r = route(url) ?? { status: 404, body: '' }
    return new Response(r.body ?? '', { status: r.status ?? 200 })
  }
  return Object.assign(fn, { calls, agents })
}

export const FIXTURE_ROUTES: Record<string, string> = {
  'https://forum.fractalaudio.com/robots.txt': 'robots.txt',
  'https://forum.fractalaudio.com/forums/news.59/index.rss': 'forum-59.rss',
  'https://forum.fractalaudio.com/forums/news.59/': 'forum-59.html',
  'https://forum.fractalaudio.com/forums/axe-fx-iii-discussion.100/index.rss': 'forum-100.rss',
  'https://forum.fractalaudio.com/forums/axe-fx-iii-discussion.100/': 'forum-100.html',
  'https://forum.fractalaudio.com/forums/am4-discussion.164/index.rss': 'forum-164.rss',
  'https://forum.fractalaudio.com/forums/am4-discussion.164/': 'forum-164.html',
  'https://forum.fractalaudio.com/forums/fractal-bot.76/index.rss': 'forum-76.rss',
}

// 저장소 구현: fileStore(로컬 디버그: state/…, public/feed.json), kvStore(Worker 운영)
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Store } from './run.ts'
import type { RobotsState, SourceState, TranslationCache } from './types.ts'

const readText = async (path: string): Promise<string | undefined> => {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return undefined
  }
}

const readJson = async <T>(path: string): Promise<T | undefined> => {
  const text = await readText(path)
  if (!text) return undefined
  try {
    return JSON.parse(text) as T
  } catch {
    return undefined // 깨진 파일은 없는 것으로 보고 새로 수집한다
  }
}

const writeText = async (path: string, text: string) => {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, text)
}

const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`

export function fileStore(root: string): Store {
  const src = (id: string) => join(root, 'state', 'sources', `${id}.json`)
  const robotsFile = join(root, 'state', 'robots.json')
  const trFile = join(root, 'state', 'translations.json')
  const feedFile = join(root, 'public', 'feed.json')
  const archiveFile = (name: string) => join(root, 'public', 'archive', `${name.replaceAll(':', '-')}.txt`)
  return {
    readSource: (id) => readJson<SourceState>(src(id)),
    writeSource: (id, s) => writeText(src(id), json(s)),
    flush: async () => {}, // 파일은 쓰기마다 즉시 저장
    async readRobots(host) {
      return (await readJson<Record<string, RobotsState>>(robotsFile))?.[host]
    },
    async writeRobots(host, r) {
      const all = (await readJson<Record<string, RobotsState>>(robotsFile)) ?? {}
      await writeText(robotsFile, json({ ...all, [host]: r }))
    },
    readTranslations: () => readJson<TranslationCache>(trFile),
    writeTranslations: (c) => writeText(trFile, json(c)),
    readArchive: (name) => readText(archiveFile(name)),
    writeArchive: (name, text) => writeText(archiveFile(name), text),
    readWarm: () => readText(join(root, 'state', 'warm-builtat.txt')),
    writeWarm: (t) => writeText(join(root, 'state', 'warm-builtat.txt'), t),
    readRunAt: () => readText(join(root, 'state', 'run-at.txt')),
    writeRunAt: (t) => writeText(join(root, 'state', 'run-at.txt'), t),
    readFeed: () => readText(feedFile),
    async writeFeed(text) {
      await writeText(feedFile, text)
      // Pages(Jekyll) 처리를 끈다. 이미 있으면 그대로 둔다
      if ((await readText(join(root, 'public', '.nojekyll'))) === undefined)
        await writeText(join(root, 'public', '.nojekyll'), '')
    },
  }
}

/** Workers KV 저장소 (운영). 키: sources(소스 상태 묶음, flush 때 1회 put; 구 src:<id>는 읽기 fallback), robots:<host>, feed, translations, archive:index, archive:<m>:w1..w5, archive:<m>:ids, warm:builtAt(평문), run:at(평문 ISO). 값은 JSON 문자열 */
export interface KV {
  get(key: string): Promise<string | null>
  put(key: string, value: string): Promise<void>
}

export function kvStore(kv: KV): Store {
  const get = async <T>(key: string): Promise<T | undefined> => {
    const text = await kv.get(key)
    if (!text) return undefined
    try {
      return JSON.parse(text) as T
    } catch {
      return undefined // 깨진 값은 없는 것으로 보고 새로 수집한다
    }
  }
  const put = (key: string, v: unknown) => kv.put(key, JSON.stringify(v))
  // 소스 상태는 한 키로 묶어 실행당 1회만 쓴다(KV 무료 쓰기 한도)
  let bundle: Record<string, SourceState> | undefined
  let dirty = false
  return {
    async readSource(id) {
      bundle ??= (await get<Record<string, SourceState>>('sources')) ?? {}
      if (bundle[id] === undefined) {
        // 이행용: 묶음에 없으면 구 키를 읽어 묶음에 옮긴다(dirty: 첫 flush로 이행 완료, 구 키는 지우지 않는다)
        const old = await get<SourceState>(`src:${id}`)
        if (old) {
          bundle[id] = old
          dirty = true
        }
      }
      return bundle[id]
    },
    async writeSource(id, s) {
      bundle ??= (await get<Record<string, SourceState>>('sources')) ?? {} // readSource 없이 쓰여도 묶음을 덮어쓰지 않도록
      bundle[id] = s
      dirty = true
    },
    async flush() {
      if (!dirty) return
      await put('sources', bundle)
      dirty = false
    },
    readRobots: (host) => get<RobotsState>(`robots:${host}`),
    writeRobots: (host, r) => put(`robots:${host}`, r),
    readTranslations: () => get<TranslationCache>('translations'),
    writeTranslations: (c) => put('translations', c),
    async readFeed() {
      return (await kv.get('feed')) ?? undefined
    },
    writeFeed: (text) => kv.put('feed', text),
    async readArchive(name) {
      return (await kv.get(`archive:${name}`)) ?? undefined
    },
    writeArchive: (name, text) => kv.put(`archive:${name}`, text),
    async readWarm() {
      return (await kv.get('warm:builtAt')) ?? undefined
    },
    writeWarm: (t) => kv.put('warm:builtAt', t),
    async readRunAt() {
      return (await kv.get('run:at')) ?? undefined
    },
    writeRunAt: (t) => kv.put('run:at', t),
  }
}

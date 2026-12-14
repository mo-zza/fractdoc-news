import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { SITE, WARM_CRON, warmSite } from '../src/warm.ts'
import { memoryStore } from './helpers.ts'

/** url → 본문/상태. 요청 URL과 본문 소비(bodyUsed) 수를 기록한다 */
function site(routes: Record<string, string | number | Error>) {
  const calls: string[] = []
  const responses: Response[] = []
  const fn = async (url: string) => {
    calls.push(url)
    const r = routes[url.slice(SITE.length)] ?? 404
    if (r instanceof Error) throw r
    const res = typeof r === 'number' ? new Response('', { status: r }) : new Response(r)
    responses.push(res)
    return res
  }
  return { fn, calls, consumed: () => responses.filter((r) => r.bodyUsed).length }
}
const BUILD = (t: string) => JSON.stringify({ builtAt: t })

describe('warmSite', () => {
  it('builtAt가 같으면 build.json 1건만 요청하고 skip', async () => {
    const store = memoryStore()
    await store.writeWarm('T1')
    const s = site({ '/build.json': BUILD('T1'), '/warm.txt': '/\n' })
    expect(await warmSite(store, s.fn)).toEqual({ builtAt: 'T1', skipped: true, ok: 0, fail: 0 })
    expect(s.calls).toEqual([`${SITE}/build.json`])
  })

  it('다르면 목록 전부 요청 + 본문 소비 + KV 갱신', async () => {
    const store = memoryStore()
    await store.writeWarm('T0')
    const s = site({ '/build.json': BUILD('T1'), '/warm.txt': '/\n/index.txt\n/releases\n', '/': 'a', '/index.txt': 'b', '/releases': 'c' })
    expect(await warmSite(store, s.fn)).toEqual({ builtAt: 'T1', skipped: false, ok: 3, fail: 0 })
    expect(s.calls.slice(2).sort()).toEqual(['/', '/index.txt', '/releases'].map((p) => SITE + p))
    expect(s.consumed()).toBe(s.calls.length) // 전부 끝까지 읽음
    expect(await store.readWarm()).toBe('T1')
  })

  it('45개 초과는 잘린다 (총 요청 47)', async () => {
    const paths = Array.from({ length: 60 }, (_, i) => `/p${i}`)
    const s = site({ '/build.json': BUILD('T1'), '/warm.txt': paths.join('\n'), ...Object.fromEntries(paths.map((p) => [p, 'x'])) })
    const r = await warmSite(memoryStore(), s.fn)
    expect(r.ok).toBe(45)
    expect(s.calls).toHaveLength(47)
    expect(s.calls).not.toContain(`${SITE}/p45`)
  })

  it('주석·빈 줄·공백은 무시', async () => {
    const s = site({ '/build.json': BUILD('T1'), '/warm.txt': '# head\n\n  /a  \n#/b\r\n/c\r\n', '/a': 'x', '/c': 'x' })
    expect(await warmSite(memoryStore(), s.fn)).toMatchObject({ ok: 2, fail: 0 })
    expect(s.calls.slice(2).sort()).toEqual([`${SITE}/a`, `${SITE}/c`])
  })

  it('개별 404·네트워크 오류는 fail 카운트만', async () => {
    const store = memoryStore()
    const s = site({ '/build.json': BUILD('T1'), '/warm.txt': '/a\n/missing\n/boom', '/a': 'x', '/boom': new Error('net') })
    expect(await warmSite(store, s.fn)).toMatchObject({ skipped: false, ok: 1, fail: 2 })
    expect(await store.readWarm()).toBe('T1')
  })

  it('build.json 실패는 throw, KV 불변', async () => {
    const store = memoryStore()
    await expect(warmSite(store, site({ '/build.json': 500 }).fn)).rejects.toThrow('build.json 500')
    await expect(warmSite(store, site({ '/build.json': '{}' }).fn)).rejects.toThrow('no builtAt')
    expect(await store.readWarm()).toBeUndefined()
  })

  it('WARM_CRON은 wrangler.toml crons와 같다', () => {
    const toml = readFileSync(fileURLToPath(new URL('../wrangler.toml', import.meta.url)), 'utf8')
    expect(toml).toContain(`"${WARM_CRON}"`)
  })
})

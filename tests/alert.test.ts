import { describe, expect, it } from 'vitest'
import { ALERT_QUIET_MS, notify } from '../src/alert.ts'
import type { KV } from '../src/store.ts'

const kv = (): KV & { m: Map<string, string> } => {
  const m = new Map<string, string>()
  return { m, get: async (k) => m.get(k) ?? null, put: async (k, v) => void m.set(k, v) }
}
const spy = () => {
  const bodies: string[] = []
  const fn = (async (_u: string, init: { body: string }) => (bodies.push(init.body), new Response('ok'))) as unknown as typeof fetch
  return { bodies, fn }
}
const T = Date.parse('2026-12-15T00:00:00Z')

describe('notify', () => {
  it('웹훅 없음 → fetch 0회, false', async () => {
    const f = spy()
    expect(await notify({}, kv(), 'k', 't', T, f.fn)).toBe(false)
    expect(f.bodies).toHaveLength(0)
  })

  it('웹훅 있음 → 1회 전송, 6시간 내 재호출은 생략, 이후엔 다시 전송', async () => {
    const f = spy()
    const store = kv()
    const env = { SLACK_WEBHOOK: 'https://hooks.example/x' }
    expect(await notify(env, store, 'k', '문제', T, f.fn)).toBe(true)
    expect(JSON.parse(f.bodies[0] ?? '')).toEqual({ text: '[fractdoc-news] 문제' })
    expect(store.m.get('alert:k')).toBe(new Date(T).toISOString())
    expect(await notify(env, store, 'k', '문제', T + ALERT_QUIET_MS - 1, f.fn)).toBe(false)
    expect(await notify(env, store, 'other', '문제', T + 1, f.fn)).toBe(true)
    expect(await notify(env, store, 'k', '문제', T + ALERT_QUIET_MS, f.fn)).toBe(true)
    expect(f.bodies).toHaveLength(3)
  })

  it('웹훅이 비-2xx면 false·억제 키 없음, 전송 성공 후 put 실패는 true', async () => {
    const env = { SLACK_WEBHOOK: 'https://hooks.example/x' }
    const store = kv()
    const bad = (async () => new Response('', { status: 500 })) as unknown as typeof fetch
    expect(await notify(env, store, 'x', 't', T, bad)).toBe(false)
    expect(store.m.has('alert:x')).toBe(false)
    const broken = { ...kv(), put: async () => { throw new Error('quota') } }
    expect(await notify(env, broken, 'x', 't', T, spy().fn)).toBe(true)
  })

  it('fetch가 reject돼도 예외 없이 false, 억제 시각은 기록 안 함', async () => {
    const store = kv()
    const fn = (async () => {
      throw new Error('net')
    }) as unknown as typeof fetch
    expect(await notify({ SLACK_WEBHOOK: 'https://hooks.example/x' }, store, 'k', 't', T, fn)).toBe(false)
    expect(store.m.size).toBe(0)
  })
})

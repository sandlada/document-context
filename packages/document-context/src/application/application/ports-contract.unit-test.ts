import { describe, expect, it } from 'vitest'
import { DocumentContextError } from '../../domain/model/errors'
import type { HostAdapter } from '../../domain/ports/host'
import { createApplication } from '../application'
import { buildPorts } from './ports-contract'
import { createFakeHostAdapter } from '../testing/fakes'

describe('ports contract', () => {
    it('[PORT #8] 每個 adapter 都可被假實作替換', () => {
        const adapter = createFakeHostAdapter()
        const app = createApplication({ host: adapter })

        expect(app.ports.host).toBe(adapter)
        expect(app.limits.maxPendingInjections).toBe(1024)
        expect(app.limits.maxSuspendedSessions).toBe(32)
    })

    it('[PORT #8] 不完整的 host adapter 以 INVALID_OPTIONS 拒絕', () => {
        const incomplete = { normalize: () => ({}) } as unknown as HostAdapter

        try {
            buildPorts({ host: incomplete })
            expect.unreachable('buildPorts should have thrown')
        } catch (error) {
            expect((error as DocumentContextError).code).toBe('INVALID_OPTIONS')
        }
    })

    it('[PORT #7] 非 DOM 平台的連線語意由 adapter 自訂', () => {
        const adapter = createFakeHostAdapter()
        const host = adapter.createHost()

        expect(adapter.connectivity.isConnected(host)).toBe(true)
        adapter.setConnected(host, false)
        expect(adapter.connectivity.isConnected(host)).toBe(false)
    })

    it('[PORT #6] Application 級上限可被覆寫', () => {
        const adapter = createFakeHostAdapter()
        const app = createApplication({
            host: adapter,
            limits: { maxPendingInjections: 4, maxSuspendedSessions: 2 },
        })

        expect(app.limits.maxPendingInjections).toBe(4)
        expect(app.limits.maxSuspendedSessions).toBe(2)
    })

    it.each([
        { label: '負數 maxPendingInjections', limits: { maxPendingInjections: -1 } },
        { label: '負數 maxSuspendedSessions', limits: { maxSuspendedSessions: -5 } },
        { label: 'NaN maxPendingInjections', limits: { maxPendingInjections: Number.NaN } },
        { label: 'NaN maxSuspendedSessions', limits: { maxSuspendedSessions: Number.NaN } },
        { label: '非整數 maxPendingInjections', limits: { maxPendingInjections: 1.5 } },
        { label: '非整數 maxSuspendedSessions', limits: { maxSuspendedSessions: 2.25 } },
        { label: 'Infinity maxPendingInjections', limits: { maxPendingInjections: Number.POSITIVE_INFINITY } },
    ])('[PORT #6] 非法的 limits ($label) 以 INVALID_OPTIONS 拒絕', ({ limits }) => {
        const adapter = createFakeHostAdapter()
        expect(() => buildPorts({ host: adapter, limits })).toThrowError(DocumentContextError)
        try {
            buildPorts({ host: adapter, limits })
            expect.unreachable('buildPorts should have thrown')
        } catch (error) {
            expect((error as DocumentContextError).code).toBe('INVALID_OPTIONS')
        }
    })
})

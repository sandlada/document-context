import { Subject } from 'rxjs'
import { describe, expect, it } from 'vitest'
import * as application from './application/index'
import * as domain from './domain/index'
import * as root from './index'
import * as dom from './infrastructure/dom/index'
import * as ssr from './infrastructure/ssr/index'

const surfaces = {
    root,
    application,
    domain,
    dom,
    ssr,
} as const

describe('public surface', () => {
    it('[API #2] 公共面不得出現 Sync 或 Async 後綴', () => {
        const offenders: string[] = []
        for (const [surface, exports] of Object.entries(surfaces)) {
            for (const name of Object.keys(exports)) {
                if (/(Sync|Async)$/.test(name)) {
                    offenders.push(`${surface}.${name}`)
                }
            }
        }
        expect(offenders).toEqual([])
    })

    it('[RX #8] 公共入口不得洩漏內部 RxJS 主題或自訂運算子', () => {
        const offenders: string[] = []
        for (const [surface, exports] of Object.entries(surfaces)) {
            for (const [name, value] of Object.entries(exports)) {
                if (value instanceof Subject || name === 'completeOnUnsubscribe') {
                    offenders.push(`${surface}.${name}`)
                }
            }
        }
        expect(offenders).toEqual([])
    })

    it('根入口匯出預接線 createApplication 與 get/setDefaultApplication，不外露領域工具 copyState / isPlainObject', () => {
        expect(typeof (root as Record<string, unknown>).createApplication).toBe('function')
        expect(typeof root.getDefaultApplication).toBe('function')
        expect(typeof root.setDefaultApplication).toBe('function')
        expect('copyState' in root).toBe(false)
        expect('isPlainObject' in root).toBe(false)
        expect(typeof domain.copyState).toBe('function')
        expect(typeof domain.isPlainObject).toBe('function')
    })
})

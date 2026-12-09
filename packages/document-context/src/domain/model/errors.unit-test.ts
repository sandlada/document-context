import { describe, expect, it } from 'vitest'
import {
    DocumentContextError,
    isDocumentContextError,
    toDocumentContextError,
    type ErrorCode,
} from './errors'

describe('errors', () => {
    it('[ERR #1] 每種失敗都有穩定識別碼', () => {
        const error = new DocumentContextError('UNKNOWN_SERVICE', 'missing')
        expect(error.code).toBe('UNKNOWN_SERVICE')
        expect(error.message).toBe('missing')
        expect(error.name).toBe('DocumentContextError')
    })

    it('[ERR #10] E-1 裁決已廢止 MOUNT_ABORTED 錯誤碼', () => {
        // @ts-expect-error MOUNT_ABORTED has been retired per E-1
        const retired: ErrorCode = 'MOUNT_ABORTED'
        expect(retired).toBe('MOUNT_ABORTED')
    })

    it('[ERR #1] isDocumentContextError 只認本庫的錯誤型別', () => {
        expect(isDocumentContextError(new DocumentContextError('HOOK_ERROR', 'x'))).toBe(true)
        expect(isDocumentContextError(new Error('x'))).toBe(false)
        expect(isDocumentContextError('x')).toBe(false)
    })

    it('[ERR #1] toDocumentContextError 保留原本的錯誤型別', () => {
        const original = new DocumentContextError('HOOK_ERROR', 'x')
        expect(toDocumentContextError(original, 'UNKNOWN_SERVICE', 'fallback')).toBe(original)
    })

    it('[ERR #1] DocumentContextError 支援標準 ES2022 ErrorOptions.cause', () => {
        const rootCause = new Error('root')
        const error = new DocumentContextError('HOOK_ERROR', 'hook failed', { cause: rootCause })
        expect(error.cause).toBe(rootCause)
    })

    it('[ERR #1] toDocumentContextError 包裝未知值並保留原始 cause', () => {
        const originalError = new Error('boom')
        const wrapped = toDocumentContextError(originalError, 'HOOK_ERROR', 'fallback')
        expect(wrapped.code).toBe('HOOK_ERROR')
        expect(wrapped.message).toBe('boom')
        expect(wrapped.cause).toBe(originalError)
        expect(wrapped.details?.['cause']).toBeInstanceOf(Error)

        const rawObject = { code: 503 }
        const wrappedObject = toDocumentContextError(rawObject, 'HOOK_ERROR', 'fallback')
        expect(wrappedObject.message).toBe('fallback')
        expect(wrappedObject.cause).toBe(rawObject)
        expect(wrappedObject.details?.['cause']).toBe(rawObject)

        const wrappedString = toDocumentContextError('string-error', 'HOOK_ERROR', 'fallback')
        expect(wrappedString.message).toBe('fallback')
        expect(wrappedString.cause).toBe('string-error')
        expect(wrappedString.details?.['cause']).toBe('string-error')
    })
})

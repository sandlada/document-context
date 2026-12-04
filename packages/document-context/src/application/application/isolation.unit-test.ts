import { describe, expect, it } from 'vitest'
import { DocumentContextError } from '../../domain/model/errors'
import { createContext, pipe } from '../../domain/model/blueprint'
import { defineToken } from '../../domain/model/token'
import { createApplication } from '../application'
import { provide } from '../api/provide'
import { createTestApplication } from '../testing/fakes'

interface NodeBuiltinProcess {
    getBuiltinModule(id: 'node:fs'): {
        existsSync(path: string): boolean
        readdirSync(dir: string, opts: { withFileTypes: true }): Array<{
            name: string
            isDirectory(): boolean
            isFile(): boolean
        }>
        readFileSync(path: string, encoding: 'utf8'): string
    }
    getBuiltinModule(id: 'node:path'): {
        dirname(p: string): string
        join(...parts: string[]): string
        relative(from: string, to: string): string
        resolve(...parts: string[]): string
    }
    getBuiltinModule(id: 'node:module'): {
        createRequire(filename: string): (id: string) => unknown
    }
    getBuiltinModule(id: 'node:url'): {
        fileURLToPath(url: string): string
    }
}

interface TsCompilerSubset {
    ScriptTarget: { ES2022: number }
    ScriptKind: { TS: number }
    createSourceFile(
        fileName: string,
        sourceText: string,
        languageVersion: number,
        setParentNodes?: boolean,
        scriptKind?: number,
    ): TsNode
    forEachChild(node: TsNode, visit: (child: TsNode) => void): void
    isImportDeclaration(node: TsNode): node is TsNode & {
        importClause?: { isTypeOnly?: boolean }
        moduleSpecifier: { text: string }
    }
    isExportDeclaration(node: TsNode): node is TsNode & {
        moduleSpecifier?: { text: string }
    }
    isIdentifier(node: TsNode): node is TsNode & { text: string }
    isPropertyAccessExpression(node: TsNode): node is TsNode & { name: TsNode }
    isPropertyAssignment(node: TsNode): node is TsNode & { name: TsNode }
    isPropertyDeclaration(node: TsNode): node is TsNode & { name: TsNode }
    isPropertySignature(node: TsNode): node is TsNode & { name: TsNode }
    isParameter(node: TsNode): node is TsNode & { name: TsNode }
    isVariableDeclaration(node: TsNode): node is TsNode & { name: TsNode }
    isFunctionDeclaration(node: TsNode): node is TsNode & { name?: TsNode }
    isMethodDeclaration(node: TsNode): node is TsNode & { name: TsNode }
    isTypeAliasDeclaration(node: TsNode): node is TsNode & { name: TsNode }
    isInterfaceDeclaration(node: TsNode): node is TsNode & { name: TsNode }
    isQualifiedName(node: TsNode): node is TsNode & { right: TsNode }
}

interface TsNode {
    parent?: TsNode
}

function loadLayerScanner(): {
    srcDir: string
    collectTsFiles: (dir: string) => string[]
    readSource: (file: string) => string
    normalize: (p: string) => string
    resolve: (...parts: string[]) => string
    dirname: (p: string) => string
    ts: TsCompilerSubset
} {
    const proc = (globalThis as unknown as { process: NodeBuiltinProcess }).process
    const fs = proc.getBuiltinModule('node:fs')
    const path = proc.getBuiltinModule('node:path')
    const mod = proc.getBuiltinModule('node:module')
    const url = proc.getBuiltinModule('node:url')

    const here = path.dirname(url.fileURLToPath(import.meta.url))
    const srcDir = path.resolve(here, '../..')
    const pkgRoot = path.resolve(srcDir, '..')
    const sitePkg = path.resolve(pkgRoot, '../site/package.json')
    const tsPath = fs.existsSync(sitePkg) ? sitePkg : path.join(pkgRoot, 'package.json')
    const ts = mod.createRequire(tsPath)('typescript') as TsCompilerSubset

    function normalize(p: string): string {
        return p.replace(/\\/g, '/')
    }

    function collectTsFiles(dir: string): string[] {
        const out: string[] = []
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name)
            if (entry.isDirectory()) {
                out.push(...collectTsFiles(full))
            } else if (
                entry.isFile() &&
                entry.name.endsWith('.ts') &&
                !entry.name.endsWith('.unit-test.ts') &&
                !entry.name.endsWith('.d.ts')
            ) {
                out.push(full)
            }
        }
        return out
    }

    return {
        srcDir,
        collectTsFiles,
        readSource: (file) => fs.readFileSync(file, 'utf8'),
        normalize,
        resolve: (...parts) => path.resolve(...parts),
        dirname: (p) => path.dirname(p),
        ts,
    }
}

function isDeclarationOrPropertyName(ts: TsCompilerSubset, node: TsNode): boolean {
    const parent = node.parent
    if (parent === undefined) {
        return false
    }
    if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
        return true
    }
    if (ts.isPropertyAssignment(parent) && parent.name === node) {
        return true
    }
    if (ts.isPropertyDeclaration(parent) && parent.name === node) {
        return true
    }
    if (ts.isPropertySignature(parent) && parent.name === node) {
        return true
    }
    if (ts.isParameter(parent) && parent.name === node) {
        return true
    }
    if (ts.isVariableDeclaration(parent) && parent.name === node) {
        return true
    }
    if (ts.isFunctionDeclaration(parent) && parent.name === node) {
        return true
    }
    if (ts.isMethodDeclaration(parent) && parent.name === node) {
        return true
    }
    if (ts.isTypeAliasDeclaration(parent) && parent.name === node) {
        return true
    }
    if (ts.isInterfaceDeclaration(parent) && parent.name === node) {
        return true
    }
    if (ts.isQualifiedName(parent) && parent.right === node) {
        return true
    }
    return false
}

describe('application isolation', () => {
    it('[SCOPE #14] 跨 Application 操作同一 Session 被拒絕', async () => {
        const { app, adapter } = createTestApplication()
        const other = createApplication({ host: adapter })
        const session = app.mount({ state: {}, providers: [], hooks: [] })(adapter.createHost())
        await session.ready

        expect(() => other.update(() => ({}))(session)).toThrow(DocumentContextError)
        expect(() => other.dispose(session)).toThrow(DocumentContextError)
    })

    it('[SCOPE #14][ERR #11] 跨 Application 拒絕的錯誤碼為 FOREIGN_SESSION', async () => {
        const { app, adapter } = createTestApplication()
        const other = createApplication({ host: adapter })
        const session = app.mount({ state: {}, providers: [], hooks: [] })(adapter.createHost())
        await session.ready

        try {
            other.update(() => ({}))(session)
            expect.unreachable('the operation should have been rejected')
        } catch (error) {
            expect((error as DocumentContextError).code).toBe('FOREIGN_SESSION')
        }
    })

    it('[PORT #3] 兩個 Application 的 singleton 槽互不影響', async () => {
        const { adapter } = createTestApplication()
        const first = createApplication({ host: adapter })
        const second = createApplication({ host: adapter })

        expect(first.ports).not.toBe(second.ports)
    })

    it('[PORT #6] keyed 暫存表與 pending 表歸 Application', async () => {
        const { app, adapter } = createTestApplication()
        const other = createApplication({ host: adapter })

        const session = app.mount({ state: {}, providers: [], hooks: [] }, { token: 'app:scoped' })(
            adapter.createHost(),
        )
        await session.ready

        expect(() => other.mount({ state: {}, providers: [], hooks: [] }, { token: 'app:scoped' })(
            adapter.createHost(),
        )).not.toThrow()
    })

    it('[SCOPE #3] 同 Application 解析不產生 context-request 事件', async () => {
        const { app, adapter } = createTestApplication()
        const host = adapter.createHost()
        const session = app.mount({ state: {}, providers: [], hooks: [] })(host)
        await session.ready

        const before = adapter.scope.requestCount()
        void app.inject('app:missing', { wait: true })(host).catch(() => undefined)

        expect(adapter.scope.requestCount()).toBe(before)
    })

    it('[PORT #5] 權威傳輸命中祖先提供者時不派發請求', async () => {
        const { app, adapter } = createTestApplication()
        const provider = adapter.createHost()
        const consumer = adapter.createHost()
        consumer.setParent(provider)
        const token = defineToken<number>()('app:local-provider')
        await app.mount(pipe(createContext({}), provide(token, () => 42)))(provider).ready

        await expect(app.inject(token)(consumer)).resolves.toBe(42)
        expect(adapter.scope.requestCount()).toBe(0)
        app.release()
    })

    it('[PORT #1] domain 層非測試原始碼不得匯入 application / infrastructure 或觸及 DOM 全域', () => {
        const { srcDir, collectTsFiles, readSource, normalize, resolve, dirname, ts } =
            loadLayerScanner()
        const domainRoot = normalize(resolve(srcDir, 'domain'))
        const domGlobals = new Set([
            'document',
            'window',
            'HTMLElement',
            'HTMLScriptElement',
            'ShadowRoot',
            'MutationObserver',
            'CustomEvent',
            'requestAnimationFrame',
        ])
        const violations: string[] = []

        for (const file of collectTsFiles(resolve(srcDir, 'domain'))) {
            const rel = normalize(file).slice(domainRoot.length + 1)
            const sf = ts.createSourceFile(file, readSource(file), ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS)
            const visit = (node: TsNode): void => {
                if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
                    const spec = node.moduleSpecifier?.text
                    if (spec !== undefined) {
                        if (spec.startsWith('.')) {
                            const target = normalize(resolve(dirname(file), spec))
                            if (!target.startsWith(`${domainRoot}/`) && target !== domainRoot) {
                                violations.push(`${rel}: forbidden relative import "${spec}"`)
                            }
                        } else if (spec === 'rxjs' || spec.startsWith('rxjs/')) {
                            const isTypeOnly =
                                ts.isImportDeclaration(node) && node.importClause?.isTypeOnly === true
                            if (!isTypeOnly) {
                                violations.push(`${rel}: domain must not have runtime rxjs import "${spec}"`)
                            }
                        } else if (spec.includes('infrastructure') || spec.includes('application')) {
                            violations.push(`${rel}: forbidden package import "${spec}"`)
                        }
                    }
                } else if (
                    ts.isIdentifier(node) &&
                    domGlobals.has(node.text) &&
                    !isDeclarationOrPropertyName(ts, node)
                ) {
                    violations.push(`${rel}: forbidden DOM identifier "${node.text}"`)
                }
                ts.forEachChild(node, visit)
            }
            visit(sf)
        }

        expect(violations).toEqual([])
    })

    it('[PORT #2] application 層非測試原始碼不得匯入 infrastructure 或觸及 DOM 全域', () => {
        const { srcDir, collectTsFiles, readSource, normalize, resolve, dirname, ts } =
            loadLayerScanner()
        const appRoot = normalize(resolve(srcDir, 'application'))
        const infraRoot = normalize(resolve(srcDir, 'infrastructure'))
        const domGlobals = new Set([
            'document',
            'window',
            'HTMLElement',
            'HTMLScriptElement',
            'ShadowRoot',
            'MutationObserver',
            'CustomEvent',
        ])
        const violations: string[] = []

        for (const file of collectTsFiles(resolve(srcDir, 'application'))) {
            const rel = normalize(file).slice(appRoot.length + 1)
            const sf = ts.createSourceFile(file, readSource(file), ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS)
            const visit = (node: TsNode): void => {
                if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
                    const spec = node.moduleSpecifier?.text
                    if (spec !== undefined) {
                        if (spec.startsWith('.')) {
                            const target = normalize(resolve(dirname(file), spec))
                            if (target === infraRoot || target.startsWith(`${infraRoot}/`)) {
                                violations.push(`${rel}: forbidden infrastructure import "${spec}"`)
                            }
                        } else if (spec.includes('infrastructure')) {
                            violations.push(`${rel}: forbidden package import "${spec}"`)
                        }
                    }
                } else if (
                    ts.isIdentifier(node) &&
                    domGlobals.has(node.text) &&
                    !isDeclarationOrPropertyName(ts, node)
                ) {
                    violations.push(`${rel}: forbidden DOM identifier "${node.text}"`)
                }
                ts.forEachChild(node, visit)
            }
            visit(sf)
        }

        expect(violations).toEqual([])
    })

    it('[PORT #4] domain 與 application 不得裸用瀏覽器或全域計時器 API', () => {
        const { srcDir, collectTsFiles, readSource, normalize, resolve, ts } = loadLayerScanner()
        const timerGlobals = new Set([
            'setTimeout',
            'clearTimeout',
            'setInterval',
            'clearInterval',
            'queueMicrotask',
            'requestAnimationFrame',
        ])
        const violations: string[] = []

        for (const layer of ['domain', 'application'] as const) {
            const layerRoot = normalize(resolve(srcDir, layer))
            for (const file of collectTsFiles(resolve(srcDir, layer))) {
                const rel = normalize(file).slice(layerRoot.length + 1)
                const sf = ts.createSourceFile(
                    file,
                    readSource(file),
                    ts.ScriptTarget.ES2022,
                    true,
                    ts.ScriptKind.TS,
                )
                const visit = (node: TsNode): void => {
                    if (
                        ts.isIdentifier(node) &&
                        timerGlobals.has(node.text) &&
                        !isDeclarationOrPropertyName(ts, node)
                    ) {
                        violations.push(`${layer}/${rel}: forbidden bare timer "${node.text}"`)
                    }
                    ts.forEachChild(node, visit)
                }
                visit(sf)
            }
        }

        expect(violations).toEqual([])
    })
})

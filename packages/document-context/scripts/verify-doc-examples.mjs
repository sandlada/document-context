import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const packageDir = path.resolve(__dirname, '..')
const srcDir = path.resolve(packageDir, 'src')

// Use TypeScript 6.x compiler API from site workspace: the package's local `typescript`
// dependency is the native tsgo preview (`ts.createSourceFile` / `createProgram` are absent).
const siteRequire = createRequire(path.resolve(__dirname, '../../site/package.json'))
const ts = siteRequire('typescript')

function collectTsFiles(dir) {
    const results = []
    const entries = fs.readdirSync(dir, { withFileTypes: true })
    for (const entry of entries) {
        const fullPath = path.join(dir, entry.name)
        if (entry.isDirectory()) {
            results.push(...collectTsFiles(fullPath))
        } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.includes('test')) {
            results.push(fullPath)
        }
    }
    return results
}

const files = collectTsFiles(srcDir)
const examples = []
let failedExamples = 0

console.log(`Scanning ${files.length} source files for @example blocks...`)

for (const file of files) {
    const content = fs.readFileSync(file, 'utf8')
    const relPath = path.relative(srcDir, file).replace(/\\/g, '/')

    const exampleRegex = /@example\s*\r?\n\s*\*?\s*```(?:ts|typescript)\r?\n([\s\S]*?)```/g
    let match

    while ((match = exampleRegex.exec(content)) !== null) {
        const rawCode = match[1]
        const cleanCode = rawCode
            .split('\n')
            .map((line) => line.replace(/^\s*\*\s?/, ''))
            .join('\n')
            .trim()

        if (!cleanCode) {
            console.error(`❌ Empty @example block in ${relPath}`)
            failedExamples += 1
            continue
        }

        const nonCommentLines = cleanCode
            .split('\n')
            .map((l) => l.trim())
            .filter((l) => l.length > 0 && !l.startsWith('//') && !l.startsWith('/*'))

        if (nonCommentLines.length < 3) {
            console.warn(`⚠️ Warning: @example in ${relPath} seems very short (${nonCommentLines.length} lines)`)
        }

        const virtualName = path.join(
            packageDir,
            `__doc_example_${examples.length}_${relPath.replace(/[\\/]/g, '_')}`,
        )
        const moduleSource = /\b(?:import|export)\b/.test(cleanCode) ? cleanCode : `${cleanCode}\nexport {}`
        examples.push({ relPath, virtualName, cleanCode, moduleSource })
    }
}

const compilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    moduleDetection: ts.ModuleDetectionKind.Force,
    lib: ['lib.esnext.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
    strict: true,
    exactOptionalPropertyTypes: true,
    noUncheckedIndexedAccess: true,
    isolatedModules: true,
    skipLibCheck: true,
    noEmit: true,
    baseUrl: packageDir,
    paths: {
        '@sandlada/document-context': ['src/index.ts'],
        '@sandlada/document-context/application': ['src/application/index.ts'],
        '@sandlada/document-context/domain': ['src/domain/index.ts'],
        '@sandlada/document-context/infrastructure/dom': ['src/infrastructure/dom/index.ts'],
        '@sandlada/document-context/infrastructure/ssr': ['src/infrastructure/ssr/index.ts'],
    },
}

const virtualFiles = new Map(examples.map((ex) => [path.normalize(ex.virtualName), ex.moduleSource]))
const host = ts.createCompilerHost(compilerOptions)
const originalGetSourceFile = host.getSourceFile.bind(host)
const originalFileExists = host.fileExists.bind(host)
const originalReadFile = host.readFile.bind(host)

host.fileExists = (fileName) =>
    virtualFiles.has(path.normalize(fileName)) || originalFileExists(fileName)
host.readFile = (fileName) =>
    virtualFiles.get(path.normalize(fileName)) ?? originalReadFile(fileName)
host.getSourceFile = (fileName, languageVersion, onError, shouldCreateNewSourceFile) => {
    const virtual = virtualFiles.get(path.normalize(fileName))
    if (virtual !== undefined) {
        return ts.createSourceFile(fileName, virtual, languageVersion, true, ts.ScriptKind.TS)
    }
    return originalGetSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile)
}

const program = ts.createProgram(
    examples.map((ex) => ex.virtualName),
    compilerOptions,
    host,
)

for (const ex of examples) {
    const sf = program.getSourceFile(ex.virtualName)
    const diagnostics = [
        ...program.getSyntacticDiagnostics(sf),
        ...program.getSemanticDiagnostics(sf),
    ]
    if (diagnostics.length > 0) {
        console.error(`❌ Error in @example block from ${ex.relPath}:`)
        for (const diag of diagnostics) {
            const text = ts.flattenDiagnosticMessageText(diag.messageText, '\n')
            console.error(`   - TS${diag.code}: ${text}`)
        }
        console.error('--- Code Snippet ---')
        console.error(ex.cleanCode)
        console.error('--------------------')
        failedExamples += 1
    }
}

console.log(`\nVerified ${examples.length} @example block(s) across ${files.length} source files.`)

if (failedExamples > 0) {
    console.error(`\n❌ Failed: ${failedExamples} example(s) have syntax or semantic/type errors.`)
    process.exit(1)
} else {
    console.log('✅ All @example blocks type-checked cleanly with 0 errors!')
}

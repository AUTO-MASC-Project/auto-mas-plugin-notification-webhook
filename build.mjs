import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = fileURLToPath(new URL('./', import.meta.url))
const dist = join(root, 'dist')
const compilerOptions = { target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.ESNext, verbatimModuleSyntax: true, rewriteRelativeImportExtensions: true }

async function buildDirectory(source, output) {
  await mkdir(output, { recursive: true })
  for (const item of await readdir(source, { withFileTypes: true })) {
    const path = join(source, item.name)
    if (item.isDirectory()) await buildDirectory(path, join(output, item.name))
    else if (item.name.endsWith('.ts')) {
      const { outputText } = ts.transpileModule(await readFile(path, 'utf8'), { fileName: path, compilerOptions })
      await writeFile(join(output, item.name.replace(/\.ts$/u, '.js')), outputText)
    } else await cp(path, join(output, item.name))
  }
}

await rm(dist, { recursive: true, force: true })
await buildDirectory(join(root, 'src'), dist)
await cp(join(root, 'LICENSE'), join(dist, 'LICENSE'))

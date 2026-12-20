#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { relative } from 'node:path'
import type { Project, ProjectOptions } from '../src/index.mjs'

const { checkFiles, createProject } = (await import(
  new URL('../index.mjs', import.meta.url).href
)) as typeof import('../src/index.mjs')
const { tryNativeCheckC } = (await import(
  new URL('../ts7-native.mjs', import.meta.url).href
)) as typeof import('../src/ts7-native.mjs')

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      project: { type: 'string', short: 'p' },
      'cache-dir': { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean' },
      watch: { type: 'boolean' },
    },
  })
  if (values.help)
    console.log('pulsec-check [files] [-p tsconfig.json] [--cache-dir path] [--json] [--watch]')
  else {
    const options: ProjectOptions = {
      tsconfig: values.project ?? (positionals.length ? undefined : 'tsconfig.json'),
      cacheDir: values['cache-dir'],
    }
    const project: Project | null = values.watch ? createProject(options) : null
    let last: string | undefined
    function check(): void {
      const nativeResults = !project && !positionals.length ? tryNativeCheckC(options) : null
      const results =
        nativeResults !== null
          ? nativeResults
          : project
            ? project.check(positionals)
            : checkFiles(positionals, options)
      const json = JSON.stringify(results)
      if (json === last) return
      last = json
      if (values.json) console.log(json)
      else
        for (const d of results)
          console.log(
            (d.fileName ? relative(process.cwd(), d.fileName) + ':' + d.line + ':' + d.column + ' ' : '') +
              d.category +
              ' TS' +
              d.code +
              ' ' +
              d.message,
          )
      process.exitCode = results.some((d) => d.category === 'error') ? 1 : 0
    }
    check()
    if (values.watch) setInterval(check, 300)
  }
} catch (e: unknown) {
  console.error(e instanceof Error ? e.message : String(e))
  process.exitCode = 2
}

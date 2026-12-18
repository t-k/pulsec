#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { relative } from 'node:path'
import { checkFiles, createProject } from '../src/index.mjs'
import { tryNativeCheckC } from '../src/ts7-native.mjs'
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
    const options = {
      tsconfig: values.project ?? (positionals.length ? undefined : 'tsconfig.json'),
      cacheDir: values['cache-dir'],
    }
    const project = values.watch ? createProject(options) : null
    let last
    function check() {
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
} catch (e) {
  console.error(e.message)
  process.exitCode = 2
}

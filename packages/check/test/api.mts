import { checkFiles, checkText, createProject, type Diagnostic } from '@pulsec/check'

const project = createProject({ tsconfig: 'tsconfig.json' })
const diagnostics: Diagnostic[] = project.check()
project.getProgram().getTypeChecker()
checkFiles([], { tsconfig: 'tsconfig.json', cacheDir: '.cache' })
checkText('let n = 1', { fileName: 'n.ts' })
diagnostics.map((d) => d.related?.map((r) => r.message))

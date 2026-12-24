// The shape of a lint configuration module. Its content is written by hand and often in the format of
// another linter, which would otherwise fail much later or not take effect at all.

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const optional = (value: unknown, type: string): boolean => value === undefined || typeof value === type

function ruleProblem(rule: unknown): string | undefined {
  if (!isObject(rule)) return 'it must be a rule object'
  if (typeof rule.name !== 'string' || !rule.name) return 'it must have a `name`'
  if (!optional(rule.typed, 'boolean')) return '`typed` must be a boolean'
  if (typeof rule.create === 'function') return undefined
  if (!isObject(rule.match)) return 'it must have a `create` function or a `match` pattern'
  if (typeof rule.match.node !== 'string') return '`match.node` must be the name of a syntax kind'
  if (typeof rule.message !== 'string') return 'it must have a `message`'
  if (!optional(rule.fix, 'function')) return '`fix` must be a function'
  return undefined
}

/** What is wrong with the default export of a configuration module, if anything. */
export function lintConfigProblem(config: unknown): string | undefined {
  if (config === undefined) return 'the module has no default export'
  if (!isObject(config)) return 'the default export must be an object such as { rules: [...] }'
  if (!optional(config.tsconfig, 'string')) return '`tsconfig` must be a string'
  if (config.rules === undefined) return undefined
  if (!Array.isArray(config.rules)) return '`rules` must be an array of rule objects'
  for (const [index, rule] of config.rules.entries()) {
    const problem = ruleProblem(rule)
    if (problem) return `rules[${index}]: ${problem}`
  }
  return undefined
}

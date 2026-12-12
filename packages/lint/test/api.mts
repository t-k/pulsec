import { defineRule, createProject, lintText } from '@pulsec/lint'
const rule = defineRule({
  name: 'typed',
  create(ctx) {
    return {
      CallExpression(node) {
        const signature = ctx.ts.checker.getResolvedSignature(node)
        if (signature && ctx.typeOf(node).isPromiseLike()) ctx.report({ node, message: 'Promise' })
      },
    }
  },
})
createProject({ rules: [rule] }).lint([])
lintText('1', {
  rules: [
    defineRule({
      name: 'syntax',
      typed: false,
      create(ctx) {
        return {
          Identifier(node) {
            ctx.report({ node, message: node.text })
          },
        }
      },
    }),
  ],
})
createProject({ rules: [rule] }).check(['a.ts']).map(d => d.code)

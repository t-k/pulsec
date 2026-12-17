#include "sym.h"
#include <string.h>

uint32_t v2_hash_name(const char *s) {
  uint32_t hash = 2166136261u;
  while (*s)
    hash = (hash ^ (unsigned char)*s++) * 16777619u;
  return hash;
}

typedef struct {
  const V2Ast *a;
  const char *source;
  V2Declare declare;
  void *data;
} Binder;

static bool bind_node(Binder *b, uint32_t i, bool exported, unsigned depth) {
  if (depth > 256)
    return false;
  const V2Ast *a = b->a;
  V2AstNode n = a->nodes[i];
  const uint32_t *kids = a->children + n.first_child;
  uint32_t id = UINT32_MAX, flags = 0, spaces = 0;
  bool def = false;
  for (uint32_t j = 0; j < n.child_count; j++) {
    uint16_t k = a->nodes[kids[j]].kind;
    exported |= k == KExportKeyword;
    def |= k == KDefaultKeyword;
    if (k == KIdentifier && (id == UINT32_MAX || n.kind == KImportSpecifier || n.kind == KExportSpecifier))
      id = kids[j];
  }
  switch (n.kind) {
  case KSourceFile: case KVariableStatement: case KVariableDeclarationList:
  case KImportDeclaration: case KNamedImports: case KNamedExports: case KExportDeclaration:
  case KImportClause: case KModuleBlock:
    for (uint32_t j = 0; j < n.child_count; j++)
      if (!bind_node(b, kids[j], exported, depth + 1))
        return false;
    if (n.kind != KImportClause || id == UINT32_MAX)
      return true;
    flags = 2097152;
    spaces = 7;
    break;
  case KImportSpecifier: case KNamespaceImport: case KImportEqualsDeclaration:
  case KExportSpecifier: case KNamespaceExport:
    exported = n.kind == KExportSpecifier || n.kind == KNamespaceExport;
    flags = 2097152;
    spaces = 7;
    break;
  case KExportAssignment:
    return b->declare(b->data, (V2Binding){"default", 7, i,
      n.child_count && a->nodes[kids[0]].kind == KIdentifier ? 2097152 : 4, SYM_VALUE, true});
  case KVariableDeclaration:
    flags = a->nodes[n.parent].flags & 3 ? 2 : 1;
    spaces = SYM_VALUE;
    break;
  case KFunctionDeclaration: flags = 16; spaces = SYM_VALUE; break;
  case KClassDeclaration: flags = 32; spaces = SYM_TYPE | SYM_VALUE; break;
  case KInterfaceDeclaration: flags = 64; spaces = SYM_TYPE; break;
  case KTypeAliasDeclaration: flags = 524288; spaces = SYM_TYPE; break;
  case KEnumDeclaration:
    flags = 256;
    for (uint32_t j = 0; j < n.child_count; j++)
      if (a->nodes[kids[j]].kind == KConstKeyword)
        flags = 128;
    spaces = 7;
    break;
  case KModuleDeclaration:
    if (n.child_count == 3 && a->nodes[kids[0]].kind == KDeclareKeyword && a->nodes[kids[1]].kind == KStringLiteral)
      return true; /* Module augmentations introduce no local binding. */
    flags = 512;
    spaces = SYM_NAMESPACE | SYM_VALUE;
    if (id != UINT32_MAX && a->atoms[id].length == 6 &&
        !memcmp(b->source + a->atoms[id].start, "global", 6) && n.child_count)
      return bind_node(b, kids[n.child_count - 1], false, depth + 1);
    break;
  default: return true;
  }
  if (id == UINT32_MAX && !def)
    return false;
  V2Atom atom = id == UINT32_MAX ? (V2Atom){0} : a->atoms[id];
  V2Binding binding = {b->source + atom.start, atom.length, i, flags, spaces, exported};
  if (exported && flags != 2097152 && id != UINT32_MAX) {
    V2Binding local = binding;
    local.exported = false;
    local.flags = spaces & SYM_VALUE ? 1048576 : 0;
    if (!b->declare(b->data, local))
      return false;
  }
  if (def) {
    binding.name = "default";
    binding.length = 7;
  }
  return b->declare(b->data, binding);
}

bool v2_bind(const V2Ast *a, const char *source, V2Declare declare, void *data) {
  if (!strncmp(source, "\xef\xbb\xbf", 3))
    source += 3;
  Binder b = {a, source, declare, data};
  return bind_node(&b, a->root, false, 0);
}

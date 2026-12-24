#include "sym.h"
#include "pal.h"
#include <string.h>

static uint32_t v2_hash_name_len(_array const uint8_t *s, size_t len)
  _requires(s._length >= len)
  _ensures(len == 0u ==> return == 2166136261u)
{
  uint32_t hash = 2166136261u;
  size_t i = 0;
  while (i < len)
    _invariant(_live(i) && _live(hash))
    _invariant(i <= len && s._length >= len)
    _invariant(i == 0u ==> hash == 2166136261u)
    _decreases(len - i)
  {
    hash = (hash ^ (uint32_t)s[i]) * 16777619u;
    i++;
  }
  return hash;
}

static bool v2_bind_depth_ok(unsigned depth)
  _ensures(return == (depth <= 256u))
{
  return depth <= 256u;
}

static bool v2_bind_is_container_kind(uint16_t kind)
  _ensures(return == (kind == KSourceFile || kind == KVariableStatement ||
                      kind == KVariableDeclarationList || kind == KImportDeclaration ||
                      kind == KNamedImports || kind == KNamedExports ||
                      kind == KExportDeclaration || kind == KImportClause ||
                      kind == KModuleBlock))
{
  return kind == KSourceFile || kind == KVariableStatement ||
         kind == KVariableDeclarationList || kind == KImportDeclaration ||
         kind == KNamedImports || kind == KNamedExports ||
         kind == KExportDeclaration || kind == KImportClause ||
         kind == KModuleBlock;
}

static bool v2_bind_is_alias_kind(uint16_t kind)
  _ensures(return == (kind == KImportSpecifier || kind == KNamespaceImport ||
                      kind == KImportEqualsDeclaration || kind == KExportSpecifier ||
                      kind == KNamespaceExport))
{
  return kind == KImportSpecifier || kind == KNamespaceImport ||
         kind == KImportEqualsDeclaration || kind == KExportSpecifier ||
         kind == KNamespaceExport;
}

static bool v2_bind_is_export_alias_kind(uint16_t kind)
  _ensures(return == (kind == KExportSpecifier || kind == KNamespaceExport))
{
  return kind == KExportSpecifier || kind == KNamespaceExport;
}

static uint32_t v2_bind_var_flags(uint16_t parent_flags)
  _ensures(((parent_flags & 3u) != 0u ==> return == 2u) &&
           ((parent_flags & 3u) == 0u ==> return == 1u))
{
  return (parent_flags & 3u) != 0u ? 2u : 1u;
}

static uint32_t v2_bind_decl_flags(uint16_t kind)
  _ensures((kind == KFunctionDeclaration ==> return == 16u) &&
           (kind == KClassDeclaration ==> return == 32u) &&
           (kind == KInterfaceDeclaration ==> return == 64u) &&
           (kind == KTypeAliasDeclaration ==> return == 524288u) &&
           (kind == KModuleDeclaration ==> return == 512u))
{
  if (kind == KFunctionDeclaration)
    return 16u;
  if (kind == KClassDeclaration)
    return 32u;
  if (kind == KInterfaceDeclaration)
    return 64u;
  if (kind == KTypeAliasDeclaration)
    return 524288u;
  if (kind == KModuleDeclaration)
    return 512u;
  return 0u;
}

static uint32_t v2_bind_decl_spaces(uint16_t kind)
  _ensures(return <= 7u &&
           (kind == KFunctionDeclaration ==> return == 1u) &&
           (kind == KClassDeclaration ==> return == 3u) &&
           (kind == KInterfaceDeclaration ==> return == 2u) &&
           (kind == KTypeAliasDeclaration ==> return == 2u) &&
           (kind == KModuleDeclaration ==> return == 5u))
{
  if (kind == KFunctionDeclaration)
    return 1u;
  if (kind == KClassDeclaration)
    return 3u;
  if (kind == KInterfaceDeclaration || kind == KTypeAliasDeclaration)
    return 2u;
  if (kind == KModuleDeclaration)
    return 5u;
  return 0u;
}

static uint32_t v2_bind_local_export_flags(uint32_t spaces)
  _ensures(((spaces & 1u) != 0u ==> return == 1048576u) &&
           ((spaces & 1u) == 0u ==> return == 0u))
{
  return (spaces & SYM_VALUE) != 0u ? 1048576u : 0u;
}

static bool v2_bind_has_utf8_bom(_array const uint8_t *s, size_t len)
  _requires(s._length >= len)
  _ensures(return == (len >= 3u && s[0] == 239u && s[1] == 187u && s[2] == 191u))
{
  return len >= 3u && s[0] == 0xefu && s[1] == 0xbbu && s[2] == 0xbfu;
}

static uint32_t v2_bind_export_assign_flags(uint32_t child_count, uint16_t first_child_kind)
  _ensures(((child_count != 0u && first_child_kind == KIdentifier) ==> return == 2097152u) &&
           (!(child_count != 0u && first_child_kind == KIdentifier) ==> return == 4u))
{
  return (child_count != 0u && first_child_kind == KIdentifier) ? 2097152u : 4u;
}

static bool v2_bind_is_module_augmentation(uint32_t child_count, uint16_t k0, uint16_t k1)
  _ensures(return == (child_count == 3u && k0 == KDeclareKeyword && k1 == KStringLiteral))
{
  return child_count == 3u && k0 == KDeclareKeyword && k1 == KStringLiteral;
}

static bool v2_bind_is_global_name(_array const uint8_t *s, size_t len)
  _requires(s._length >= len)
  _ensures(return == (len == 6u && s[0] == 103u && s[1] == 108u && s[2] == 111u &&
                      s[3] == 98u && s[4] == 97u && s[5] == 108u))
{
  return len == 6u && s[0] == 'g' && s[1] == 'l' && s[2] == 'o' &&
         s[3] == 'b' && s[4] == 'a' && s[5] == 'l';
}

static bool v2_bind_needs_local_export(bool exported, uint32_t flags, uint32_t id)
  _ensures(return == (exported && flags != 2097152u && id != 4294967295u))
{
  return exported && flags != 2097152u && id != UINT32_MAX;
}

uint32_t v2_hash_name(const char *s) {
  return v2_hash_name_len((const uint8_t *)s, strlen(s));
}

typedef struct {
  const V2Ast *a;
  const char *source;
  V2Declare declare;
  void *data;
} Binder;

static bool bind_node(Binder *b, uint32_t i, bool exported, unsigned depth) {
  if (!v2_bind_depth_ok(depth))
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
  if (v2_bind_is_container_kind(n.kind)) {
    for (uint32_t j = 0; j < n.child_count; j++)
      if (!bind_node(b, kids[j], exported, depth + 1))
        return false;
    if (n.kind != KImportClause || id == UINT32_MAX)
      return true;
    flags = 2097152;
    spaces = 7;
  } else if (v2_bind_is_alias_kind(n.kind)) {
    exported = v2_bind_is_export_alias_kind(n.kind);
    flags = 2097152;
    spaces = 7;
  } else switch (n.kind) {
  case KExportAssignment: {
    uint16_t first_kind = n.child_count ? a->nodes[kids[0]].kind : 0;
    return b->declare(b->data, (V2Binding){"default", 7, i,
      v2_bind_export_assign_flags(n.child_count, first_kind), SYM_VALUE, true});
  }
  case KVariableDeclaration: case KBindingElement: {
    /* 分割代入では、パターンの中の名前を1つずつ宣言する。初期化式の識別子は宣言ではない。 */
    uint32_t target = 0;
    if (n.kind == KBindingElement && n.child_count > 1) {
      const char *at = b->source + a->nodes[kids[0]].end;
      for (;;) {
        at += strspn(at, " \t\r\n");
        if (at[0] == '/' && at[1] == '*') {
          const char *end = strstr(at + 2, "*/");
          if (!end)
            return false;
          at = end + 2;
        } else if (at[0] == '/' && at[1] == '/') {
          at += strcspn(at + 2, "\r\n") + 2;
        } else
          break;
      }
      if (a->nodes[kids[0]].kind == KDotDotDotToken || *at == ':')
        target = 1;
      else if (*at != '=')
        return false;
    }
    uint32_t name = n.child_count ? kids[target] : UINT32_MAX;
    if (name != UINT32_MAX && (a->nodes[name].kind == KObjectBindingPattern || a->nodes[name].kind == KArrayBindingPattern)) {
      for (uint32_t j = 0; j < a->nodes[name].child_count; j++) {
        uint32_t element = a->children[a->nodes[name].first_child + j];
        if (a->nodes[element].kind == KBindingElement && a->nodes[element].child_count && !bind_node(b, element, exported, depth + 1))
          return false;
      }
      return true;
    }
    if (name == UINT32_MAX || a->nodes[name].kind != KIdentifier)
      return false;
    id = name;
    uint32_t list = n.parent;
    while (list != UINT32_MAX && a->nodes[list].kind != KVariableDeclarationList)
      list = a->nodes[list].parent;
    if (list == UINT32_MAX)
      return false;
    flags = v2_bind_var_flags(a->nodes[list].flags);
    spaces = SYM_VALUE;
    break;
  }
  case KFunctionDeclaration:
  case KClassDeclaration:
  case KInterfaceDeclaration:
  case KTypeAliasDeclaration:
    flags = v2_bind_decl_flags(n.kind);
    spaces = v2_bind_decl_spaces(n.kind);
    break;
  case KEnumDeclaration:
    flags = 256;
    for (uint32_t j = 0; j < n.child_count; j++)
      if (a->nodes[kids[j]].kind == KConstKeyword)
        flags = 128;
    spaces = 7;
    break;
  case KModuleDeclaration:
    if (n.child_count == 3 && v2_bind_is_module_augmentation(n.child_count, a->nodes[kids[0]].kind, a->nodes[kids[1]].kind))
      return true; /* Module augmentations introduce no local binding. */
    flags = v2_bind_decl_flags(n.kind);
    spaces = v2_bind_decl_spaces(n.kind);
    if (id != UINT32_MAX &&
        v2_bind_is_global_name((const uint8_t *)(b->source + a->atoms[id].start), a->atoms[id].length) &&
        n.child_count)
      return bind_node(b, kids[n.child_count - 1], false, depth + 1);
    break;
  default: return true;
  }
  if (id == UINT32_MAX && !def)
    return false;
  V2Atom atom = id == UINT32_MAX ? (V2Atom){0} : a->atoms[id];
  V2Binding binding = {b->source + atom.start, atom.length, i, flags, spaces, exported};
  if (v2_bind_needs_local_export(exported, flags, id)) {
    V2Binding local = binding;
    local.exported = false;
    local.flags = v2_bind_local_export_flags(spaces);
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
  if (v2_bind_has_utf8_bom((const uint8_t *)source, strnlen(source, 3)))
    source += 3;
  Binder b = {a, source, declare, data};
  return bind_node(&b, a->root, false, 0);
}

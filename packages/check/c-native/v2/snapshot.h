#pragma once
#include "sym.h"

enum { STRINGS, ATOMS, FILES, NODES, CHILDREN, SYMBOLS, DECLARATIONS, GLOBALS, HIGH_FLAGS, SECTION_COUNT };
typedef struct { uint32_t offset, count; } V2Section;
typedef struct {
  uint32_t magic, version, endian, alignment, size, checksum, lib_version, reserved;
  V2Section section[SECTION_COUNT];
} V2Header;
typedef struct {
  uint64_t mask[2];
  uint32_t name, source, first, count;
} V2File;
typedef struct { uint32_t name, first_decl, next; } V2Symbol;
typedef struct { uint32_t file, node, spaces, flags, next; } V2Declaration;
typedef struct {
  const V2Header *header;
  const char *strings;
  const V2Atom *atoms;
  const V2File *files;
  const V2AstNode *nodes;
  const uint32_t *children;
  const V2Symbol *symbols;
  const V2Declaration *decls;
  const uint32_t *globals;
  const uint16_t *high_flags;
} V2Snapshot;

#define V2_MAGIC 0x324c5350u
#define V2_ENDIAN 0x01020304u
#define V2_NONE UINT32_MAX
extern const uint32_t v2_stride[SECTION_COUNT];
uint32_t v2_checksum(const void *, size_t);
bool v2_snapshot_validate(V2Snapshot *, const void *, size_t);
bool v2_embedded(V2Snapshot *);
bool v2_activate(const V2Snapshot *, const char *, uint64_t[2]);
const V2Symbol *v2_lookup(const V2Snapshot *, const char *);
uint32_t v2_spaces(const V2Snapshot *, const V2Symbol *, const uint64_t[2]);

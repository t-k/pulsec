#pragma once
#include "ast.h"

enum { SYM_VALUE = 1, SYM_TYPE = 2, SYM_NAMESPACE = 4 };
typedef struct {
  const char *name;
  uint32_t length, node, flags, spaces;
  bool exported;
} V2Binding;
typedef bool (*V2Declare)(void *, V2Binding);
bool v2_bind(const V2Ast *, const char *, V2Declare, void *);
uint32_t v2_hash_name(const char *);

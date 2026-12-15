#include "v2.h"

static V2TypeKind check_module(const Module *m) {
  /* No module has a complete lowering yet, including empty declarations. */
  (void)m;
  return TYPE_POISON;
}

void v2_run_project(Project *p) {
  for (size_t i = 0; i < p->count; i++) {
    Module *m = p->files[i];
    if (check_module(m) == TYPE_POISON)
      m->unsupported = true;
  }
}

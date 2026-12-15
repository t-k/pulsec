#pragma once
#include <stdio.h>

typedef enum { V2_CAT_ERROR, V2_CAT_WARNING, V2_CAT_MESSAGE, V2_CAT_SUGGESTION } V2Category;

typedef struct V2DiagChild V2DiagChild;
struct V2DiagChild {
  const char *message;
  const V2DiagChild *children;
  size_t child_count;
};

typedef struct V2Diag V2Diag;
typedef V2Diag V2DiagRelated;
struct V2Diag {
  int code;
  V2Category category;
  const char *rule, *message;
  const char *file_name;
  unsigned line, column; /* One-based, with columns in UTF-16 code units. */
  const V2DiagChild *children;
  size_t child_count;
  const V2DiagRelated *related;
  size_t related_count;
};

void v2_emit_diag_json(FILE *out, const V2Diag *diag);
void v2_emit_diag_text(FILE *out, const V2Diag *diag);

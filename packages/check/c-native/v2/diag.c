#include "diag.h"
#include "../json.h"

static void message(FILE *out, bool json, const char *text, const V2DiagChild *children, size_t count, size_t depth) {
  if (json)
    json_fragment(out, text, true);
  else
    fputs(text, out);
  for (size_t i = 0; i < count; i++) {
    fputs(json ? "\\n" : "\n", out);
    for (size_t j = 0; j <= depth; j++)
      fputs("  ", out);
    const V2DiagChild *child = &children[i];
    message(out, json, child->message, child->children, child->child_count, depth + 1);
  }
}

static void string_field(FILE *out, const char *key, const char *value) {
  if (value && *value) {
    fprintf(out, "\"%s\":\"", key);
    json_fragment(out, value, true);
    fputs("\",", out);
  }
}

void v2_emit_diag_json(FILE *out, const V2Diag *d) {
  static const char *const categories[] = {"error", "warning", "message", "suggestion"};
  fputc('{', out);
  string_field(out, "fileName", d->file_name);
  if (d->line)
    fprintf(out, "\"line\":%u,", d->line);
  if (d->column)
    fprintf(out, "\"column\":%u,", d->column);
  string_field(out, "ruleId", d->rule);
  if (d->code)
    fprintf(out, "\"code\":%d,", d->code);
  string_field(out, "category", categories[d->category]);
  fputs("\"message\":\"", out);
  message(out, true, d->message, d->children, d->child_count, 0);
  fputc('"', out);
  if (d->related_count) {
    fputs(",\"related\":[", out);
    for (size_t i = 0; i < d->related_count; i++) {
      if (i)
        fputc(',', out);
      v2_emit_diag_json(out, &d->related[i]);
    }
    fputc(']', out);
  }
  fputc('}', out);
}

void v2_emit_diag_text(FILE *out, const V2Diag *d) {
  if (d->file_name && *d->file_name)
    fprintf(out, "%s:%u:%u ", d->file_name, d->line, d->column);
  if (d->code)
    fprintf(out, "TS%d ", d->code);
  fprintf(out, "%s ", d->rule ? d->rule : "");
  message(out, false, d->message, d->children, d->child_count, 0);
  fputc('\n', out);
}

#pragma once
#include "types.h"

void v2_run_project(Project *p);
int v2_dump_ast(Project *p);
int v2_dump_symbols(Project *p);

/* PALはproject.cの定義と前方宣言を別々に出力する。 */
#ifndef C2PULSE
size_t v2_wildcard_star(const uint8_t *, size_t);
bool v2_wildcard_pattern_valid(const uint8_t *, size_t);
bool v2_wildcard_match(const uint8_t *, size_t, const uint8_t *, size_t);
#endif

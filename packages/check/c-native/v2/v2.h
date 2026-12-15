#pragma once
#include "../check.h"

/* A diagnosed type error can be complete. Poison always means incomplete. */
typedef enum { TYPE_ERROR, TYPE_POISON } V2TypeKind;

void v2_run_project(Project *p);
int v2_dump_ast(Project *p);

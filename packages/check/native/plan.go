package main

import (
	"context"
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/compiler"
)

// Plain go builds retain the reference compiler as a compatibility path.
var coldBatch func(*compiler.Program, context.Context, []*ast.SourceFile) (map[*ast.SourceFile][]*ast.Diagnostic, int, int)

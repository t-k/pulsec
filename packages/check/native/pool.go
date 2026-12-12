package main

import (
	"github.com/microsoft/typescript-go/internal/compiler"
	"github.com/microsoft/typescript-go/internal/core"
)

// NewProgram constructs its checker pool synchronously. Restore the
// request-local options before checking eligibility or caching diagnostics.
func newCheckProgram(opts compiler.ProgramOptions, cpus int, reference, limited bool) *compiler.Program {
	config := opts.Config
	restore := tuneCheckerPool(config.CompilerOptions(), len(config.FileNames()), cpus, reference, limited)
	defer restore()
	return compiler.NewProgram(opts)
}

func tuneCheckerPool(opts *core.CompilerOptions, roots, cpus int, reference, limited bool) func() {
	if reference || limited || opts.Checkers != nil || roots < 128 || cpus < 4 {
		return func() {}
	}
	// Additional checkers duplicate type caches. Six improved cold latency
	// on large multi-root projects with less memory overhead than eight.
	count := 6
	opts.Checkers = &count
	return func() { opts.Checkers = nil }
}

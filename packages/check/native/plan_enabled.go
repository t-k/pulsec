//go:build pulsec_plan

package main

import "github.com/microsoft/typescript-go/internal/compiler"

func init() { coldBatch = (*compiler.Program).PulsecDiagnostics }

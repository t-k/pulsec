package main

import (
	"maps"
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/core"
)

const (
	chunkStream localType = 1 << (41 + iota)
	chunkReader
	chunkBufferPromise
	chunkVoidPromise
	chunkBufferCallback
	chunkVoidCallback
)

type chunkScope struct {
	base byteScope
	sigs map[string]chunkSignature
}

type chunkSignature struct {
	values []localType
	result localType
	used   bool
	async  bool
}

type chunkBlock struct {
	scope     *chunkScope
	callbacks map[string]chunkSignature
	vars      map[string]*localBinding
	facts     map[string]localType
	expected  localType
	async     bool
	closure   bool
	loops     int
}

func chunkModule(l classLinks, n standardNames) bool {
	f, g := l.home, n.globals
	stmts := f.Statements.Nodes
	if len(stmts) == 0 || len(stmts) > 24 || g == nil || !g.iterable || !g.promiseConstructor || !n.function || !strings.Contains(f.Text(), "ReadableStream") || !safeModuleText(f.Text()) || len(f.Diagnostics()) != 0 || len(f.DiagnosticDirectives()) != 0 || len(f.CommentDirectives) != 0 {
		return false
	}
	if l.program.Options().GetEmitScriptTarget() < core.ScriptTargetES2017 {
		return false
	}
	for _, k := range []string{"ReadableStream", "ReadableStreamGetReaderOptions", "ReadableStreamDefaultReader", "ReadableStreamGenericReader", "ReadableStreamReadResult", "ReadableStreamReadValueResult", "ReadableStreamReadDoneResult"} {
		if !g.domInterface(k) {
			return false
		}
	}
	for _, k := range []string{"Array", "ArrayConstructor", "ArrayBuffer", "ArrayBufferConstructor", "ArrayBufferLike", "ArrayBufferTypes", "Uint8Array", "Uint8ArrayConstructor", "Math", "Promise", "PromiseLike", "Number", "String", "CallableFunction", "Function", "undefined"} {
		if !g.unmodified(k) || f.Locals[k] != nil {
			return false
		}
	}
	s := chunkScope{base: byteScope{links: l, globals: g, values: map[string]*localBinding{}}, sigs: map[string]chunkSignature{}}
	for _, stmt := range stmts {
		d := chunkConst(stmt)
		if d == nil || d.Type() != nil || d.Initializer() == nil || !localIdentifier(d.Name()) {
			return false
		}
		k := d.Name().Text()
		if !s.available(k) {
			return false
		}
		fn := d.Initializer()
		if !ast.IsArrowFunction(fn) {
			if stmt.Modifiers() != nil || !s.base.addNumber(k, fn) {
				return false
			}
			continue
		}
		export := onlyModifier(stmt, ast.KindExportKeyword)
		if !export && stmt.Modifiers() != nil {
			return false
		}
		sig, ok := chunkFunction(f, fn, false)
		if !ok {
			return false
		}
		if fn.Modifiers() != nil {
			if sig.result != localString.join(localNull) && sig.result != byteBuffer && sig.result != localVoid {
				return false
			}
		}
		sig.used = export
		s.sigs[k] = sig
	}
	for _, stmt := range stmts {
		d := chunkConst(stmt)
		fn := d.Initializer()
		if !ast.IsArrowFunction(fn) {
			continue
		}
		b := chunkBlock{scope: &s, vars: map[string]*localBinding{}, callbacks: map[string]chunkSignature{}, facts: map[string]localType{}}
		if !b.check(fn, s.sigs[d.Name().Text()], 0) {
			return false
		}
	}
	for _, sig := range s.sigs {
		if !sig.used {
			return false
		}
	}
	for _, v := range s.base.values {
		if !v.used {
			return false
		}
	}
	return len(s.sigs) > 0
}

func chunkConst(n *ast.Node) *ast.Node {
	if !ast.IsVariableStatement(n) {
		return nil
	}
	return dictionaryConst(n.AsVariableStatement().DeclarationList)
}

func (s *chunkScope) available(k string) bool {
	_, declared := s.sigs[k]
	switch k {
	case "ReadableStream", "ReadableStreamDefaultReader", "Number", "CallableFunction", "Function":
		return false
	}
	return !declared && s.base.available(k)
}

func chunkFunction(f *ast.SourceFile, fn *ast.Node, nested bool) (chunkSignature, bool) {
	sig := chunkSignature{async: fn.Modifiers() != nil}
	if fn.TypeParameterList() != nil || !ast.IsBlock(fn.Body()) || !(taskBlock{file: f}).arrow(fn) || len(fn.Parameters()) == 0 || len(fn.Parameters()) > 4 || fn.Modifiers() != nil && !onlyModifier(fn, ast.KindAsyncKeyword) {
		return sig, false
	}
	t := fn.Type()
	if fn.Modifiers() != nil && t != nil {
		t = providerArg(t)
		if t == nil || !hasName(fn.Type().AsTypeReferenceNode().TypeName, "Promise") {
			return sig, false
		}
	}
	if t == nil && nested {
		sig.result = localVoid
	} else {
		sig.result = chunkType(t)
	}
	for _, p := range fn.Parameters() {
		t := chunkType(p.Type())
		if t == 0 || !plainParameter(p) || p.Initializer() != nil {
			return sig, false
		}
		sig.values = append(sig.values, t)
	}
	return sig, sig.result != 0
}

func chunkType(n *ast.Node) localType {
	if n == nil {
		return 0
	}
	switch n.Kind {
	case ast.KindUndefinedKeyword:
		return localUndefined
	case ast.KindVoidKeyword:
		return localVoid
	case ast.KindNumberKeyword:
		return localNumber
	case ast.KindLiteralType:
		if n.AsLiteralTypeNode().Literal.Kind == ast.KindNullKeyword {
			return localNull
		}
	case ast.KindUnionType:
		var out localType
		for _, x := range n.AsUnionTypeNode().Types.Nodes {
			t := chunkType(x)
			if t == 0 {
				return 0
			}
			out = out.join(t)
		}
		return out
	case ast.KindFunctionType:
		s := n.Parameters()
		if n.TypeParameterList() == nil && len(s) == 1 && plainParameter(s[0]) && s[0].Initializer() == nil && localIdentifier(s[0].Name()) && chunkType(s[0].Type()) == byteView && chunkType(n.Type()) == byteBuffer.join(chunkBufferPromise) {
			return chunkBufferCallback
		}
	case ast.KindTypeReference:
		a := providerArg(n)
		switch n.AsTypeReferenceNode().TypeName.Text() {
		case "ReadableStream":
			if byteAnnotation(a) == byteView {
				return chunkStream
			}
		case "Promise":
			if simpleTypeName(a) == "ArrayBuffer" {
				return chunkBufferPromise
			}
		}
	}
	return byteAnnotation(n)
}

func (b chunkBlock) check(fn *ast.Node, sig chunkSignature, depth int) bool {
	b.expected, b.async, b.loops = sig.result, fn.Modifiers() != nil, 0
	old := maps.Clone(b.vars)
	for i, p := range fn.Parameters() {
		if !b.bind(p.Name(), sig.values[i], false) {
			return false
		}
		b.facts[p.Name().Text()] = sig.values[i]
	}
	ok, stop := b.block(fn.Body().Statements(), depth+1)
	return ok && (stop || b.expected == localVoid) && b.usedSince(old)
}

func (b chunkBlock) bind(id *ast.Node, t localType, mutable bool) bool {
	if t == 0 || !localIdentifier(id) || !b.scope.available(id.Text()) || b.vars[id.Text()] != nil {
		return false
	}
	b.vars[id.Text()] = &localBinding{kind: t, mutable: mutable}
	return true
}

func (b chunkBlock) fork() chunkBlock {
	b.vars = maps.Clone(b.vars)
	b.facts = maps.Clone(b.facts)
	b.callbacks = maps.Clone(b.callbacks)
	return b
}

func (b chunkBlock) widenSlots(slots map[string]bool) {
	if len(b.vars) == 0 {
		return
	}
	names := make([]string, 0, len(b.vars))
	decls := make([]uint64, 0, len(b.vars))
	currs := make([]uint64, 0, len(b.vars))
	flags := make([]uint8, 0, len(b.vars))
	for name, v := range b.vars {
		names = append(names, name)
		decls = append(decls, uint64(v.kind))
		currs = append(currs, uint64(b.kind(name)))
		if v.mutable && (slots == nil || slots[name]) {
			flags = append(flags, 1)
		} else {
			flags = append(flags, 0)
		}
	}
	out := make([]uint64, len(names))
	if !verifiedWidenCapturedBatch(decls, currs, flags, out, uint32(len(names))) {
		return
	}
	for i, name := range names {
		b.facts[name] = localType(out[i])
	}
}

func (b chunkBlock) usedSince(outer map[string]*localBinding) bool {
	for name, v := range b.vars {
		if outer[name] == nil && !v.used {
			return false
		}
	}
	return true
}

func (b chunkBlock) kind(name string) localType {
	if t, ok := b.facts[name]; ok {
		return t
	}
	if v := b.vars[name]; v != nil {
		return v.kind
	}
	return 0
}

func (b chunkBlock) isNeverBinding(n *ast.Node) bool {
	if !ast.IsIdentifier(n) {
		return false
	}
	name := n.Text()
	v := b.vars[name]
	if v == nil {
		return false
	}
	t, ok := b.facts[name]
	if ok && t == 0 {
		v.used = true
		return true
	}
	return false
}

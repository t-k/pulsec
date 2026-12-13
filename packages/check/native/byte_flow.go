package main

import (
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/core"
)

// Keep the backing store in the type. A view over an arbitrary buffer
// cannot be returned where the caller requires an unshared ArrayBuffer.
const (
	byteBuffer localType = 1 << (21 + iota)
	byteShared
	byteView
	byteSharedView
	byteRequest
	byteDecoder
	byteHeaders
	byteEncoder
	byteBatch
	byteDigest
	byteChunks
	byteDataView
	byteCallback
	byteFormPromise
	byteNever
	byteInput
	byteRecord
	byteSource
	byteTextTask
	byteBufferLike = byteBuffer | byteShared
	byteViews      = byteView | byteSharedView
)

func byteAnnotation(n *ast.Node) localType {
	if n == nil {
		return 0
	}
	if n.Kind == ast.KindStringKeyword {
		return localString
	}
	if n.Kind == ast.KindUnionType {
		var set localType
		for _, t := range n.AsUnionTypeNode().Types.Nodes {
			v := byteAnnotation(t)
			if v == 0 {
				return 0
			}
			set = set.join(v)
		}
		return set
	}
	switch simpleTypeName(n) {
	case "ArrayBufferLike":
		return byteBufferLike
	case "ArrayBuffer":
		return byteBuffer
	case "Uint8Array":
		return byteViews
	}
	if ast.IsTypeReferenceNode(n) && hasName(n.AsTypeReferenceNode().TypeName, "Uint8Array") && len(n.TypeArguments()) == 1 && simpleTypeName(n.TypeArguments()[0]) == "ArrayBuffer" {
		return byteView
	}
	return 0
}

type byteSignature struct {
	fn            *ast.Node
	input, result localType
	flag          bool
	fields        localFields
	params        []localType
	required      int
	async         bool
}
type byteScope struct {
	links                   classLinks
	globals                 *globalValues
	node                    bool
	functions               map[string]byteSignature
	constants               map[string]bool
	values                  map[string]*localBinding
	aliases                 map[string]localFields
	callback                string
	inputAlias, recordAlias string
	recordFields            localFields
	aliasUse                map[string]bool
}

func byteBuiltin(key string) bool {
	switch key {
	case "ArrayBufferView", "JSON", "Array", "Response", "DataView", "FormData", "RangeError", "Math", "crypto", "Promise", "Request", "ArrayBuffer", "ArrayBufferLike", "Uint8Array", "String", "TextDecoder", "TextEncoder", "atob", "btoa", "TypeError", "undefined":
		return true
	}
	return false
}

func byteModule(l classLinks, names standardNames, node bool) bool {
	f := l.home
	nodes := f.Statements.Nodes
	if len(nodes) == 0 || len(nodes) > 48 || len(f.Text()) > 1<<16 || (!strings.Contains(f.Text(), "Uint8Array") && !strings.Contains(f.Text(), "TextDecoder") && !strings.Contains(f.Text(), "ArrayBuffer") && !strings.Contains(f.Text(), "Promise.all")) || !names.exclude || names.globals == nil || !names.globals.iterable || len(f.Diagnostics()) != 0 || len(f.DiagnosticDirectives()) != 0 || strings.Contains(f.Text(), "///") || strings.Contains(f.Text(), "@jsx") || !byteDirectives(f) || node && l.program.GetEmitModuleFormatOfFile(f) != core.ModuleKindESNext {
		return false
	}
	for _, key := range []string{"Uint8Array", "Uint8ArrayConstructor", "ArrayBuffer", "ArrayBufferConstructor", "ArrayBufferLike", "ArrayBufferTypes", "String", "StringConstructor"} {
		if !names.globals.unmodified(key) {
			return false
		}
	}
	l.used = map[string]bool{}
	for len(nodes) > 0 && ast.IsImportDeclaration(nodes[0]) {
		if !l.imports(nodes[:1]) {
			return false
		}
		imp := nodes[0].AsImportDeclaration()
		phase := imp.ImportClause.AsImportClause().PhaseModifier
		if phase != ast.KindUnknown && (phase != ast.KindTypeKeyword || node) || !ast.IsStringLiteral(imp.ModuleSpecifier) || node && !strings.HasSuffix(imp.ModuleSpecifier.Text(), ".js") {
			return false
		}
		nodes = nodes[1:]
	}
	for key := range l.used {
		if byteBuiltin(key) {
			return false
		}
	}
	s := byteScope{links: l, globals: names.globals, node: node, functions: map[string]byteSignature{}, constants: map[string]bool{}, values: map[string]*localBinding{}, aliases: map[string]localFields{}}
	for _, stmt := range nodes {
		var fn, id *ast.Node
		switch stmt.Kind {
		case ast.KindTypeAliasDeclaration:
			if !s.callbackType(stmt) && !s.addParserType(stmt) && !s.viewAlias(stmt) {
				return false
			}
			continue
		case ast.KindVariableStatement:
			d := dictionaryConst(stmt.AsVariableStatement().DeclarationList)
			if d == nil || d.Initializer() == nil {
				return false
			}
			id, fn = d.Name(), d.Initializer()
			if d.Type() != nil {
				if !s.addCodec(stmt, d) && !s.addParser(stmt, d) {
					return false
				}
				continue
			}
			if !ast.IsArrowFunction(fn) {
				if stmt.Modifiers() != nil || !s.available(id.Text()) {
					return false
				}
				if !ast.IsStringLiteral(fn) {
					if s.addValue(id.Text(), fn) || s.addNumber(id.Text(), fn) {
						continue
					}
					return false
				}
				s.constants[id.Text()] = false
				continue
			}
			if s.available(id.Text()) && s.viewArrow(stmt, id.Text(), fn) {
				continue
			}
			if fn.Modifiers() != nil {
				return false
			}
		case ast.KindFunctionDeclaration:
			if stmt.Name() == nil || !localIdentifier(stmt.Name()) || stmt.AsFunctionDeclaration().AsteriskToken != nil {
				return false
			}
			fn, id = stmt, stmt.Name()
			if s.available(id.Text()) && s.bufferFunction(fn) {
				continue
			}
		default:
			return false
		}
		if !onlyModifier(stmt, ast.KindExportKeyword) || !s.available(id.Text()) {
			return false
		}
		sig := byteFunction(fn, false)
		if sig.fn == nil {
			return false
		}
		s.functions[id.Text()] = sig
	}
	for key, sig := range s.functions {
		b := byteBlock{owner: key, scope: s, vars: map[string]*localBinding{}, result: sig.result, fields: sig.fields}
		if sig.params != nil {
			if !b.checkBuffer(sig) {
				return false
			}
			continue
		}
		b.owner = ""
		p := sig.fn.Parameters()[0]
		if !b.bind(p.Name(), sig.input, false) || !b.body(sig.fn.Body()) || !b.allUsed() {
			return false
		}
	}
	for _, v := range s.values {
		if !v.used {
			return false
		}
	}
	for _, used := range s.constants {
		if !used {
			return false
		}
	}
	for _, used := range s.aliasUse {
		if !used {
			return false
		}
	}
	for _, used := range l.used {
		if !used {
			return false
		}
	}
	return len(s.functions) > 0
}

func (s byteScope) available(key string) bool {
	_, imported := s.links.used[key]
	_, constant := s.constants[key]
	return key != s.inputAlias && key != s.recordAlias && key != s.callback && !imported && !constant && s.values[key] == nil && s.aliases[key] == nil && s.functions[key].fn == nil && !byteBuiltin(key)
}

func byteFunction(fn *ast.Node, external bool) byteSignature {
	args := fn.Parameters()
	if fn.TypeParameterList() != nil || fn.Body() == nil || len(args) < 1 || len(args) > 2 || !plainParameter(args[0]) || !localIdentifier(args[0].Name()) || args[0].Initializer() != nil {
		return byteSignature{}
	}
	in, out := byteAnnotation(args[0].Type()), byteAnnotation(fn.Type())
	if in == 0 || out == 0 {
		return byteSignature{}
	}
	if len(args) == 2 {
		p := args[1]
		if !external || p.AsParameterDeclaration().DotDotDotToken != nil || !ast.IsIdentifier(p.Name()) || p.Type() != nil || p.Initializer() == nil || p.Initializer().Kind != ast.KindFalseKeyword && p.Initializer().Kind != ast.KindTrueKeyword {
			return byteSignature{}
		}
	}
	return byteSignature{fn: fn, input: in, result: out, flag: len(args) == 2}
}

func (s byteScope) external(key string) *ast.Node {
	if _, ok := s.links.used[key]; !ok {
		return nil
	}
	d := s.links.resolve(s.links.home, key, true)
	if d == nil {
		return nil
	}
	f := ast.GetSourceFileOfNode(d)
	if s.node && s.links.program.GetEmitModuleFormatOfFile(f) != core.ModuleKindESNext {
		return nil
	}
	for _, id := range []string{"Uint8Array", "ArrayBuffer", "ArrayBufferLike", "TextEncoder", "TextDecoder"} {
		if f.Locals[id] != nil {
			return nil
		}
	}
	return d
}

func (s byteScope) signature(key string) byteSignature {
	if sig := s.functions[key]; sig.fn != nil {
		return sig
	}
	d := s.external(key)
	if d != nil && ast.IsVariableDeclaration(d) {
		if d.Type() != nil || d.Initializer() == nil || !ast.IsArrowFunction(d.Initializer()) || d.Initializer().Modifiers() != nil || dictionaryConst(d.Parent) != d {
			return byteSignature{}
		}
		return byteFunction(d.Initializer(), true)
	}
	if d == nil || !ast.IsFunctionDeclaration(d) || !onlyModifier(d, ast.KindExportKeyword) || d.AsFunctionDeclaration().AsteriskToken != nil {
		return byteSignature{}
	}
	return byteFunction(d, true)
}

// Ambient libraries can add overloads even with skipLibCheck. All
// declarations must preserve the bundled string-to-string contract.
func (g globalValues) stringCodec(key string) bool {
	if g.dom[key] == nil {
		return false
	}
	for _, table := range g.extra {
		if sym := table[key]; sym != nil {
			for _, d := range sym.Declarations {
				if !ast.IsFunctionDeclaration(d) || d.TypeParameterList() != nil || d.Type() == nil || d.Type().Kind != ast.KindStringKeyword || len(d.Parameters()) != 1 {
					return false
				}
				p := d.Parameters()[0]
				if !plainParameter(p) || hasName(p.Name(), "this") || p.Type().Kind != ast.KindStringKeyword {
					return false
				}
			}
		}
	}
	return true
}

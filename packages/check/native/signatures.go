package main

import (
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/compiler"
)

// A signature can only name previously verified types and its own bound
// parameter. The map records actual uses, including references in callbacks.
type signatures struct {
	*shapeParser
	types map[string]bool
}

func importedSignature(program *compiler.Program, f *ast.SourceFile, augmented map[*ast.SourceFile]bool) bool {
	stmts := f.Statements.Nodes
	if len(stmts) < 2 || len(stmts) > 32 || len(f.Diagnostics()) != 0 || len(f.Imports()) != 1 || !ast.IsImportDeclaration(stmts[0]) || !ast.IsTypeAliasDeclaration(stmts[1]) || !safeModuleText(f.Text()) {
		return false
	}
	imp := stmts[0].AsImportDeclaration()
	if stmts[0].Modifiers() != nil || imp.Attributes != nil || imp.ImportClause == nil {
		return false
	}
	clause := imp.ImportClause.AsImportClause()
	if clause.PhaseModifier != ast.KindTypeKeyword || clause.Name() != nil || clause.NamedBindings == nil || !ast.IsNamedImports(clause.NamedBindings) {
		return false
	}
	items := clause.NamedBindings.AsNamedImports().Elements.Nodes
	if len(items) != 1 || items[0].AsImportSpecifier().IsTypeOnly {
		return false
	}
	name := items[0].Name().Text()
	target := localTarget(program, f, imp.ModuleSpecifier, augmented)
	decl := uniqueExport(target, originalName(items[0]))
	if !validBinding(name) || decl == nil || !ast.IsClassDeclaration(decl) && !ast.IsInterfaceDeclaration(decl) {
		return false
	}
	body := f.Text()[stmts[0].End():]
	if ast.IsInterfaceDeclaration(decl) && len(decl.TypeParameters()) != 0 && interfaceAlias(program, target, decl, name, body, augmented) {
		return true
	}
	for _, param := range decl.TypeParameters() {
		if param.AsTypeParameterDeclaration().DefaultType == nil {
			return false
		}
	}
	return closedSignatures(body, name)
}

func (s signatures) record(optional bool) {
	s.need("{")
	names := map[string]bool{}
	for !s.take("}") {
		key := s.ident()
		if optional {
			switch key {
			case "toString", "toLocaleString", "valueOf", "constructor", "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable":
				panic(shapeUnsupported{})
			}
		}
		if names[key] || !s.take("?") && optional {
			panic(shapeUnsupported{})
		}
		names[key] = true
		s.need(":")
		s.signature()
		if !s.take(";") && !s.take(",") && !s.newline && s.tok != "}" {
			panic(shapeUnsupported{})
		}
	}
}

func (s signatures) signature() {
	s.enter()
	defer func() { s.depth-- }()
	s.take("|")
	for {
		switch {
		case s.tok == "{":
			s.record(false)
		case s.tok == "<" || s.tok == "(":
			var generic string
			if s.take("<") {
				generic = s.ident()
				if _, exists := s.types[generic]; exists {
					panic(shapeUnsupported{})
				}
				s.types[generic] = false
				s.need(">")
			}
			s.need("(")
			if generic == "" && (s.tok == "|" || s.tok == "{") {
				s.signature()
				s.need(")")
				break
			}
			if !s.take(")") {
				s.ident()
				s.take("?")
				s.need(":")
				s.signature()
				s.need(")")
			}
			if s.newline || s.tok != "=" || !strings.HasPrefix(s.rest, ">") {
				panic(shapeUnsupported{})
			}
			s.next()
			s.need(">")
			s.signature()
			if generic != "" {
				if !s.types[generic] {
					panic(shapeUnsupported{})
				}
				delete(s.types, generic)
			}
			return
		case s.stringLiteral():
		case shapePrimitive(s.tok) || s.tok == "undefined" || s.tok == "void" || s.tok == "unknown":
			s.next()
		default:
			name := s.ident()
			if _, ok := s.types[name]; !ok {
				panic(shapeUnsupported{})
			}
			s.types[name] = true
		}
		if !s.take("|") && !s.take("&") {
			return
		}
	}
}

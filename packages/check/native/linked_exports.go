package main

import (
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/compiler"
)

// Resolve direct signatures without instantiating the imported module's types.
// Only a single exported alias or shorthand object may follow the imports.
func linkedExport(program *compiler.Program, f *ast.SourceFile, augmented map[*ast.SourceFile]bool, exclude bool) (ok bool) {
	stmts := f.Statements.Nodes
	if len(stmts) < 2 || len(stmts) > 17 || len(stmts) != len(f.Imports())+1 || !safeModuleText(f.Text()) || len(f.Diagnostics()) != 0 {
		return false
	}
	last := stmts[len(stmts)-1]
	alias := ast.IsTypeAliasDeclaration(last)
	if !alias && !ast.IsVariableStatement(last) {
		return false
	}
	defer func() {
		if r := recover(); r != nil {
			if _, bad := r.(shapeUnsupported); !bad {
				panic(r)
			}
			ok = false
		}
	}()
	bindings := map[string]*ast.Node{}
	targets := map[*ast.SourceFile]bool{}
	for _, stmt := range stmts[:len(stmts)-1] {
		if !ast.IsImportDeclaration(stmt) || stmt.Modifiers() != nil {
			return false
		}
		imp := stmt.AsImportDeclaration()
		if imp.Attributes != nil || imp.ImportClause == nil || imp.ImportClause.Name() != nil {
			return false
		}
		clause := imp.ImportClause.AsImportClause()
		if clause.PhaseModifier != ast.KindUnknown || clause.NamedBindings == nil || !ast.IsNamedImports(clause.NamedBindings) {
			return false
		}
		target := localTarget(program, f, imp.ModuleSpecifier, augmented)
		if target == nil {
			return false
		}
		targets[target] = true
		items := clause.NamedBindings.AsNamedImports().Elements.Nodes
		if len(items) == 0 {
			return false
		}
		for _, item := range items {
			name := item.Name().Text()
			if !validBinding(name) || strings.HasPrefix(name, "__") || name == "Exclude" || bindings[name] != nil || item.AsImportSpecifier().IsTypeOnly || item.AsImportSpecifier().PropertyName != nil {
				return false
			}
			sym := target.Symbol.Exports[name]
			if sym == nil || len(sym.Declarations) != 1 || !directExport(target, name, alias) {
				return false
			}
			decl := sym.Declarations[0]
			if alias {
				if !ast.IsTypeAliasDeclaration(decl) {
					return false
				}
				for _, param := range decl.TypeParameters() {
					t := param.AsTypeParameterDeclaration()
					if t.Constraint != nil || t.DefaultType != nil || param.Modifiers() != nil {
						return false
					}
				}
			} else if !ast.IsVariableDeclaration(decl) && !ast.IsFunctionDeclaration(decl) {
				return false
			}
			bindings[name] = decl
		}
	}
	p := shapeParser{rest: f.Text()[stmts[len(stmts)-2].End():], comments: true}
	p.next()
	p.need("export")
	if !alias {
		p.need("const")
		if bindings[p.ident()] != nil {
			return false
		}
		p.need("=")
		p.need("{")
		for !p.take("}") {
			key := p.ident()
			if bindings[key] == nil {
				return false
			}
			delete(bindings, key)
			if !p.take(",") {
				p.need("}")
				break
			}
		}
		p.take(";")
		if len(bindings) != 0 || p.tok != "" {
			return false
		}
	} else {
		n := p.declaration()
		if n.tag != "alias" || p.tok != "" || len(n.kids) != 2 || bindings[n.text] != nil || n.text == "Exclude" {
			return false
		}
		params := n.kids[0].kids
		if n.kids[0].tag == "param" {
			params = n.kids[:1]
		}
		scope := map[string]bool{}
		for _, param := range params {
			if _, dup := scope[param.text]; len(param.kids) != 0 || dup || bindings[param.text] != nil || param.text == "Exclude" || param.text == n.text {
				return false
			}
			scope[param.text] = false
		}
		used := map[string]bool{}
		if !linkedType(n.kids[1], scope, bindings, used, exclude) || len(used) != len(bindings) {
			return false
		}
		for _, referenced := range scope {
			if !referenced {
				return false
			}
		}
	}
	// A dependency through the importing module can invalidate even a simple
	// shorthand initializer. Bound graph exploration and decline unknown edges.
	queue := make([]*ast.SourceFile, 0, len(targets))
	for target := range targets {
		queue = append(queue, target)
	}
	budget := 64
	for len(queue) > 0 {
		dep := queue[0]
		queue = queue[1:]
		for _, spec := range dep.Imports() {
			budget--
			if budget < 0 {
				return false
			}
			next := localTarget(program, dep, spec, augmented)
			if next == nil || next == f {
				return false
			}
			if !targets[next] {
				targets[next] = true
				queue = append(queue, next)
			}
		}
	}
	return true
}

// Unconstrained applications forward distinct, unresolved type parameters.
// Do not specialize an arbitrary imported conditional with concrete arguments.
func linkedType(n *shapeNode, params map[string]bool, bindings map[string]*ast.Node, used map[string]bool, exclude bool) bool {
	switch n.tag {
	case "name":
		if _, ok := params[n.text]; ok {
			params[n.text] = true
			return true
		}
		decl := bindings[n.text]
		if decl == nil || len(decl.TypeParameters()) != 0 {
			return false
		}
		used[n.text] = true
		return true
	case "apply":
		if n.text != "Exclude" {
			decl := bindings[n.text]
			if decl == nil || len(decl.TypeParameters()) != len(n.kids) {
				return false
			}
			seen := map[string]bool{}
			for _, arg := range n.kids {
				if _, ok := params[arg.text]; arg.tag != "name" || !ok || seen[arg.text] {
					return false
				}
				seen[arg.text] = true
				params[arg.text] = true
			}
			used[n.text] = true
			return true
		}
		if !exclude || len(n.kids) != 2 {
			return false
		}
	case "tuple", "conditional", "union":
	default:
		return false
	}
	for _, child := range n.kids {
		if !linkedType(child, params, bindings, used, exclude) {
			return false
		}
	}
	return true
}

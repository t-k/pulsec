package main

import (
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/compiler"
)

// A reference is identified by its declaration, not by the spelling of an
// import. Value uses must have a runtime binding throughout the export chain.
type classLinks struct {
	program   *compiler.Program
	home      *ast.SourceFile
	augmented map[*ast.SourceFile]bool
	used      map[string]bool
}

func (l classLinks) resolve(file *ast.SourceFile, key string, value bool) *ast.Node {
	if key == "" || strings.HasPrefix(key, "__") {
		return nil
	}
	sym := file.Locals[key]
	if sym == nil || len(sym.Declarations) != 1 {
		return nil
	}
	d := sym.Declarations[0]
	if !ast.IsImportSpecifier(d) {
		if file == l.home {
			return nil
		}
		return d
	}
	if file == l.home {
		l.used[key] = true
	}
	for range 8 {
		var spec *ast.Node
		if ast.IsImportSpecifier(d) {
			imp := d.Parent.Parent.Parent.AsImportDeclaration()
			clause := imp.ImportClause.AsImportClause()
			if imp.Attributes != nil || value && (d.AsImportSpecifier().IsTypeOnly || clause.PhaseModifier != ast.KindUnknown) {
				return nil
			}
			spec = imp.ModuleSpecifier
		} else if ast.IsExportSpecifier(d) {
			exp := d.Parent.Parent.AsExportDeclaration()
			if exp.Attributes != nil || value && (d.AsExportSpecifier().IsTypeOnly || exp.IsTypeOnly) {
				return nil
			}
			spec = exp.ModuleSpecifier
		} else {
			return d
		}
		key = originalName(d)
		if key == "" {
			return nil
		}
		if spec == nil {
			local := file.Locals[key]
			if local == nil || len(local.Declarations) != 1 {
				return nil
			}
			d = local.Declarations[0]
		} else {
			file = localTarget(l.program, file, spec, l.augmented)
			if file == nil || file == l.home {
				return nil
			}
			d = uniqueExport(file, key)
			if d == nil {
				return nil
			}
		}
	}
	return nil
}

func (l classLinks) named(n *ast.Node) *ast.Node {
	if n == nil || !ast.IsTypeReferenceNode(n) {
		return nil
	}
	id := n.AsTypeReferenceNode().TypeName
	if !ast.IsIdentifier(id) {
		return nil
	}
	return l.resolve(ast.GetSourceFileOfNode(n), id.Text(), false)
}

func (l classLinks) imports(nodes []*ast.Node) bool {
	for _, n := range nodes {
		if !ast.IsImportDeclaration(n) || n.Modifiers() != nil {
			return false
		}
		imp := n.AsImportDeclaration()
		if imp.Attributes != nil || imp.ImportClause == nil || imp.ImportClause.Name() != nil {
			return false
		}
		c := imp.ImportClause.AsImportClause()
		if c.PhaseModifier != ast.KindUnknown && c.PhaseModifier != ast.KindTypeKeyword || c.NamedBindings == nil || !ast.IsNamedImports(c.NamedBindings) {
			return false
		}
		items := c.NamedBindings.AsNamedImports().Elements.Nodes
		if len(items) == 0 {
			return false
		}
		for _, item := range items {
			if !ast.IsIdentifier(item.Name()) || !validBinding(item.Name().Text()) || item.AsImportSpecifier().IsTypeOnly && c.PhaseModifier == ast.KindTypeKeyword {
				return false
			}
			key := item.Name().Text()
			if _, dup := l.used[key]; dup {
				return false
			}
			l.used[key] = false
		}
	}
	return true
}

func emptyLiteral(n *ast.Node) bool {
	return n != nil && ast.IsObjectLiteralExpression(n) && len(n.Properties()) == 0
}

// A fresh empty record satisfies a record with no required properties.
// Index signatures constrain only those keys that are actually present.
func acceptsEmpty(n *ast.Node) bool {
	switch n.Kind {
	case ast.KindParenthesizedType:
		return acceptsEmpty(n.Type())
	case ast.KindUnionType:
		return n.ForEachChild(acceptsEmpty)
	case ast.KindIntersectionType:
		return !n.ForEachChild(func(part *ast.Node) bool { return !acceptsEmpty(part) })
	case ast.KindTypeLiteral:
		for _, m := range n.Members() {
			if m.Kind != ast.KindIndexSignature && (!ast.IsPropertySignatureDeclaration(m) || m.QuestionToken() == nil) {
				return false
			}
		}
		return true
	}
	return false
}

func (l classLinks) sameBound(a, b *ast.Node) bool {
	if a == nil || b == nil {
		return a == b
	}
	if a.Kind == ast.KindStringKeyword {
		return b.Kind == a.Kind
	}
	if simpleTypeName(a) == "" || simpleTypeName(b) == "" {
		return false
	}
	d := l.named(a)
	return d != nil && ast.IsTypeAliasDeclaration(d) && len(d.TypeParameters()) == 0 && d == l.named(b)
}

func (l classLinks) parameters(child, base, ref *ast.Node) bool {
	params, original := child.TypeParameters(), base.TypeParameters()
	if len(params) == 0 || len(params) > len(original) || len(params) != len(ref.TypeArguments()) {
		return false
	}
	seen := map[string]bool{}
	for i, p := range params {
		name := p.Name().Text()
		if _, shadow := l.used[name]; shadow || !validBinding(name) || seen[name] || p.Modifiers() != nil || simpleTypeName(ref.TypeArguments()[i]) != name {
			return false
		}
		seen[name] = true
		a, b := p.AsTypeParameterDeclaration(), original[i].AsTypeParameterDeclaration()
		if !l.sameBound(a.Constraint, b.Constraint) || a.DefaultType == nil {
			return false
		}
		if a.Constraint != nil && a.Constraint.Kind == ast.KindStringKeyword {
			if a.DefaultType.Kind != ast.KindLiteralType || !ast.IsStringLiteral(a.DefaultType.AsLiteralTypeNode().Literal) {
				return false
			}
		} else {
			d := l.named(a.DefaultType)
			bound := l.named(a.Constraint)
			if d == nil || bound == nil || simpleTypeName(a.DefaultType) == "" || !ast.IsTypeAliasDeclaration(d) || len(d.TypeParameters()) != 0 || d.Type().Kind != ast.KindTypeLiteral || len(d.Type().Members()) != 0 || !acceptsEmpty(bound.Type()) {
				return false
			}
		}
	}
	for _, p := range original[len(params):] {
		if p.AsTypeParameterDeclaration().DefaultType == nil {
			return false
		}
	}
	return true
}

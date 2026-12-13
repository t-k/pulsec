package main

import (
	"maps"
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/compiler"
)

// Facts are lower bounds on what is known about every possible substitution.
// A valid expression with no useful upper bound still carries factValid.
type typeFact uint16

func (f typeFact) join(g typeFact) typeFact {
	return typeFact(verifiedJoin(uint64(f), uint64(g)))
}
func (f typeFact) intersect(g typeFact) typeFact {
	return typeFact(verifiedIntersect(uint64(f), uint64(g)))
}
func (f typeFact) exclude(g typeFact) typeFact {
	return typeFact(verifiedExclude(uint64(f), uint64(g)))
}

const (
	factValid typeFact = 1 << iota
	factArray
	factMutable
	factNumber
	factBool
	factBoolArray
	factKey
	factKeyArray
	factObject
	factString
)

type typeVariable struct {
	boundDecl *ast.Node
	literals  []string
	record    *ast.Node
	facts     typeFact
	keys      []*ast.Node
}
type symbolicScope struct {
	externalInterface func(*ast.SourceFile, string) bool
	nonBottom         func(*ast.Node) bool
	results           map[*ast.Node]typeFact
	names             standardNames
	decls             map[string]*ast.Node
	vars              map[string]typeVariable
	current           *ast.Node
	delayed           bool
	computed          map[string]*ast.Node
	symbols           map[string]bool
	namespaces        map[string]*ast.SourceFile
	closed            bool
	strictAliases     bool
	edges             map[*ast.Node][]*ast.Node
	depth             int
}

func symbolicModule(p *compiler.Program, f *ast.SourceFile, augmented map[*ast.SourceFile]bool, names standardNames) bool {
	nodes := f.Statements.Nodes
	if len(nodes) == 0 || len(nodes) > 128 || !ast.IsTypeAliasDeclaration(nodes[len(nodes)-1]) || len(f.Diagnostics()) != 0 || !symbolicText(f) {
		return false
	}
	strict := p.Options().NoUnusedLocals.IsTrue() || p.Options().NoUnusedParameters.IsTrue()
	if strict && !strictAliases(nodes) {
		return false
	}
	s := symbolicScope{closed: strict, strictAliases: strict, results: map[*ast.Node]typeFact{}, names: names, decls: map[string]*ast.Node{}}
	s.externalInterface = func(file *ast.SourceFile, name string) bool {
		sym := file.Locals[name]
		if sym == nil || len(sym.Declarations) != 1 {
			return false
		}
		decl := sym.Declarations[0]
		if ast.IsImportSpecifier(decl) {
			src := localTarget(p, file, decl.Parent.Parent.Parent.AsImportDeclaration().ModuleSpecifier, augmented)
			decl = uniqueExport(src, originalName(decl))
		}
		return decl != nil && ast.IsInterfaceDeclaration(decl)
	}
	s.nonBottom = func(bound *ast.Node) bool {
		return nonBottomConstraint(p, ast.GetSourceFileOfNode(bound), bound, augmented, map[*ast.Node]bool{})
	}
	if len(f.Imports()) == 0 {
		s.closed = true
		return s.closedDeclarations(nodes)
	}
	seen := map[*ast.Node]bool{}
	exported := false
	var local []*ast.Node
	for i, n := range nodes {
		if ast.IsTypeAliasDeclaration(n) || ast.IsInterfaceDeclaration(n) || ast.IsVariableStatement(n) {
			if ast.IsVariableStatement(n) {
				s.closed = true
				local = append(local, n)
				continue
			}
			if len(local) == 0 && len(nodes)-i > 1 {
				s.closed = true
			}
			if n.Modifiers() != nil {
				if !onlyModifier(n, ast.KindExportKeyword) {
					return false
				}
				exported = true
			}
			if !s.closed && (!s.add(n.Name(), n) || len(n.TypeParameters()) == 0) {
				return false
			}
			local = append(local, n)
			continue
		}
		if len(local) != 0 || !ast.IsImportDeclaration(n) || n.Modifiers() != nil {
			return false
		}
		imp := n.AsImportDeclaration()
		if imp.Attributes != nil || imp.ImportClause == nil || imp.ImportClause.Name() != nil {
			return false
		}
		c := imp.ImportClause.AsImportClause()
		if c.NamedBindings == nil || !ast.IsNamedImports(c.NamedBindings) && !ast.IsNamespaceImport(c.NamedBindings) || c.PhaseModifier != ast.KindUnknown && c.PhaseModifier != ast.KindTypeKeyword {
			return false
		}
		target := localTarget(p, f, imp.ModuleSpecifier, augmented)
		if target == nil {
			return false
		}
		if ast.IsNamespaceImport(c.NamedBindings) {
			if c.PhaseModifier != ast.KindTypeKeyword || !ast.IsIdentifier(c.NamedBindings.Name()) || !validBinding(c.NamedBindings.Name().Text()) || s.decls[c.NamedBindings.Name().Text()] != nil || s.namespaces[c.NamedBindings.Name().Text()] != nil {
				return false
			}
			if s.namespaces == nil {
				s.namespaces = map[string]*ast.SourceFile{}
			}
			s.namespaces[c.NamedBindings.Name().Text()] = target
			s.closed = true
			continue
		}
		items := c.NamedBindings.AsNamedImports().Elements.Nodes
		if len(items) == 0 {
			return false
		}
		for _, item := range items {
			if item.AsImportSpecifier().IsTypeOnly && c.PhaseModifier == ast.KindTypeKeyword {
				return false
			}
			decl := uniqueExport(target, originalName(item))
			if (decl == nil || ast.IsExportSpecifier(decl) || ast.IsVariableDeclaration(decl)) && c.PhaseModifier == ast.KindUnknown && !item.AsImportSpecifier().IsTypeOnly {
				key := s.importedSymbol(p, target, originalName(item), augmented)
				if key == nil || !s.add(item.Name(), key) {
					return false
				}
				if s.computed == nil {
					s.computed = map[string]*ast.Node{}
				}
				s.computed[item.Name().Text()] = key
				continue
			}
			if decl == nil || ast.IsTypeAliasDeclaration(decl) && !separateAlias(p, f, target, decl.Type(), augmented, seen, 0) || !ast.IsInterfaceDeclaration(decl) && !ast.IsTypeAliasDeclaration(decl) || !s.add(item.Name(), decl) {
				return false
			}
		}
	}
	if !exported {
		return false
	}
	if s.closed {
		return s.closedDeclarations(local) && (!strict || aliasDependenciesSeparate(p, f))
	}
	for _, n := range local {
		s.current = n
		s.vars = map[string]typeVariable{}
		optional := false
		for _, v := range n.TypeParameters() {
			t := v.AsTypeParameterDeclaration()
			need := s.bound(t.Constraint)
			if t.DefaultType != nil {
				optional = true
				if t.DefaultType.Kind != ast.KindTupleType || len(t.DefaultType.AsTupleTypeNode().Elements.Nodes) != 0 || need&factArray == 0 {
					return false
				}
			} else if optional {
				return false
			}
			if v.Modifiers() != nil || !s.bind(v.Name(), need) {
				return false
			}
		}
		if s.typ(n.Type()) == 0 {
			return false
		}
	}
	return true
}

func (s symbolicScope) add(name, decl *ast.Node) bool {
	if !ast.IsIdentifier(name) || !validBinding(name.Text()) || strings.HasPrefix(name.Text(), "__") || s.symbols[name.Text()] || s.decls[name.Text()] != nil || s.namespaces[name.Text()] != nil {
		return false
	}
	s.decls[name.Text()] = decl
	return true
}

func (s symbolicScope) bind(n *ast.Node, fact typeFact) bool {
	if fact == 0 || !validBinding(n.Text()) || s.decls[n.Text()] != nil || s.namespaces[n.Text()] != nil {
		return false
	}
	if _, exists := s.vars[n.Text()]; exists {
		return false
	}
	s.vars[n.Text()] = typeVariable{facts: fact}
	return true
}

func (s symbolicScope) branch(c *ast.ConditionalTypeNode) typeFact {
	if s.typ(c.CheckType) == 0 {
		return 0
	}
	yes := s
	yes.vars = maps.Clone(s.vars)
	inferred := map[string]typeVariable{}
	if !s.pattern(c.ExtendsType, false, inferred) {
		return 0
	}

	if key := simpleTypeName(c.CheckType); key != "" {
		if v, ok := yes.vars[key]; ok {
			if s.keySet(c.ExtendsType) {
				v.keys = append(v.keys[:len(v.keys):len(v.keys)], c.ExtendsType)
			}
			if d := s.interfaceBound(c.ExtendsType); d != nil {
				v.record = d
			}
			v.facts = v.facts.join(s.bound(c.ExtendsType))
			if arrayBound(c.ExtendsType) || s.strictAliases && ast.IsTypeReferenceNode(c.ExtendsType) && hasName(c.ExtendsType.AsTypeReferenceNode().TypeName, "ReadonlyArray") && s.builtin(c.ExtendsType) == 1 {
				v.facts = v.facts.join(factArray)
			}
			yes.vars[key] = v
		}
	}
	// Inferred names enter scope only after narrowing the original operand.
	// Key constraints on a hidden variable do not apply to the new binding.
	for name := range inferred {
		if _, hidden := s.vars[name]; hidden {
			for k, v := range yes.vars {
				if v.indexes(name) {
					v.keys = nil
					yes.vars[k] = v
				}
			}
		}
	}
	maps.Copy(yes.vars, inferred)
	// A conditional alias defers its branch references. Its test and
	// extends clause must resolve before the alias can be used recursively.
	s.delayed = s.delayed || !s.closed || s.deferredTest(c.CheckType) || s.deferredTuple(c)
	yes.delayed = s.delayed
	return yes.typ(c.TrueType).intersect(s.typ(c.FalseType))
}

package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/scanner"
)

// Validate a single inheritance chain within the closed library index. Keep
// the type parameters of each ancestor in its own scope. Textual identity of
// member types is sufficient only if all substitutions preserve that scope.
func (s ambientSignature) heritage(child *ast.Node) bool {
	if child.AsInterfaceDeclaration().HeritageClauses == nil {
		return true
	}
	members := map[string]*ast.Node{}
	overloads := map[string][]*ast.Node{}
	for _, m := range child.Members() {
		if m.Kind == ast.KindCallSignature || m.Kind == ast.KindConstructSignature {
			if members[m.Kind.String()] != nil {
				return false
			}
			members[m.Kind.String()] = m
			continue
		}
		if !ast.IsMethodSignatureDeclaration(m) && !ast.IsPropertySignatureDeclaration(m) {
			return false
		}
		key := scanner.GetTextOfNode(m.Name())
		if members[key] != nil {
			if !ast.IsMethodSignatureDeclaration(m) || !ast.IsMethodSignatureDeclaration(members[key]) {
				return false
			}
			overloads[key] = append(overloads[key], m)
			continue
		}
		members[key] = m
	}
	seen := map[*ast.Node]bool{child: true}
	identity := true
	for current := child; current != nil; {
		bases := ast.GetExtendsHeritageClauseElements(current)
		if len(bases) != 1 || !ast.IsTypeReferenceNode(bases[0]) || !s.reference(bases[0]) {
			return false
		}
		name := bases[0].AsTypeReferenceNode().TypeName
		if !ast.IsIdentifier(name) {
			return false
		}
		key := name.Text()
		if _, ok := s.params[key]; ok {
			return false
		}
		if s.index[s.namespace+key] != nil {
			key = s.namespace + key
		} else {
			s.namespace = ""
		}
		var next *ast.Node
		for _, base := range s.index[key] {
			if !ast.IsInterfaceDeclaration(base) || seen[base] || len(seen) >= 64 {
				return false
			}
			seen[base] = true
			identity = identity && forwardsParameters(bases[0], base)
			for _, parent := range base.Members() {
				switch parent.Kind {
				case ast.KindIndexSignature:
					// A numeric index does not constrain ordinary nonnumeric names.
					if len(parent.Parameters()) != 1 || parent.Parameters()[0].Type().Kind != ast.KindNumberKeyword {
						return false
					}
					for _, m := range members {
						if !numericProperty(m, parent, base, bases[0]) {
							return false
						}
					}
				case ast.KindCallSignature, ast.KindConstructSignature:
					if m := members[parent.Kind.String()]; m != nil && !s.coversCall(child, parent) {
						return false
					}
				case ast.KindPropertySignature, ast.KindMethodSignature:
					key := scanner.GetTextOfNode(parent.Name())
					m := members[key]
					if m == nil || compatibleMember(child, base, m, parent, identity) || s.covariant(m, parent) {
						continue
					}
					if !broadMethod(m, parent) {
						found := false
						for _, other := range overloads[key] {
							found = found || broadMethod(other, parent)
						}
						if !found {
							return false
						}
					}
				}
			}
			if base.AsInterfaceDeclaration().HeritageClauses != nil {
				if next != nil {
					return false
				}
				next = base
			}
		}
		current = next
		if current != nil {
			s.params = map[string]*ast.Node{}
			if !s.bind(current.TypeParameters()) {
				return false
			}
		}
	}
	return true
}

func forwardsParameters(ref, decl *ast.Node) bool {
	if !ast.IsTypeReferenceNode(ref) {
		return false
	}
	args, params := ref.TypeArguments(), decl.TypeParameters()
	if len(args) != len(params) {
		return false
	}
	for i, p := range params {
		if simpleTypeName(args[i]) != p.Name().Text() {
			return false
		}
	}
	return true
}

func selfReference(ref, decl *ast.Node) bool {
	return forwardsParameters(ref, decl) && ast.IsIdentifier(ref.AsTypeReferenceNode().TypeName) && ref.AsTypeReferenceNode().TypeName.Text() == decl.Name().Text()
}

func compatibleMember(child, base, m, parent *ast.Node, identity bool) bool {
	if m.Kind != parent.Kind || m.Type() == nil || parent.Type() == nil || m.QuestionToken() != nil && parent.QuestionToken() == nil {
		return false
	}
	if m.Kind == ast.KindMethodSignature {
		if len(m.TypeParameters()) != 0 || len(parent.TypeParameters()) != 0 || len(m.Parameters()) != len(parent.Parameters()) {
			return false
		}
		if len(m.Parameters()) == 0 && selfReference(m.Type(), child) && selfReference(parent.Type(), base) {
			return true
		}
		for i, arg := range m.Parameters() {
			other := parent.Parameters()[i]
			if arg.Type() == nil || other.Type() == nil || (arg.AsParameterDeclaration().DotDotDotToken != nil) != (other.AsParameterDeclaration().DotDotDotToken != nil) || scanner.GetTextOfNode(arg.Type()) != scanner.GetTextOfNode(other.Type()) {
				return false
			}
		}
	}
	return identity && scanner.GetTextOfNode(m.Type()) == scanner.GetTextOfNode(parent.Type())
}

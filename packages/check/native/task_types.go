package main

import "github.com/microsoft/typescript-go/internal/ast"

// Each task has a single unconstrained type variable. Keep the awaited
// result distinct from a concrete value, even inside a nested callback.
type taskType uint8

const (
	_ taskType = iota
	taskNumber
	taskSet
	taskObject
	taskThunk
	taskPromise
	taskResolve
	taskFunction
	taskResult
	taskBool
	taskOptional taskType = 128
)

func taskArg(t *ast.Node, key string) *ast.Node {
	if t == nil || !ast.IsTypeReferenceNode(t) || !hasName(t.AsTypeReferenceNode().TypeName, key) || len(t.TypeArguments()) != 1 || t.TypeArgumentList().HasTrailingComma() {
		return nil
	}
	return t.TypeArguments()[0]
}
func taskSignature(fn *ast.Node) string {
	if len(fn.TypeParameters()) != 1 || fn.TypeParameterList().HasTrailingComma() || len(fn.Parameters()) == 0 {
		return ""
	}
	tp := fn.TypeParameters()[0]
	if tp.Modifiers() != nil || tp.AsTypeParameterDeclaration().Constraint != nil || tp.AsTypeParameterDeclaration().DefaultType != nil || !publicName(tp.Name().Text()) {
		return ""
	}
	k := tp.Name().Text()
	p := fn.Parameters()[0]
	if k == "Promise" || k == "Set" || !plainParameter(p) || !localIdentifier(p.Name()) || p.Initializer() != nil || !ast.IsFunctionTypeNode(p.Type()) || p.Type().TypeParameterList() != nil || len(p.Type().Parameters()) != 0 || simpleTypeName(p.Type().Type()) != k || simpleTypeName(taskArg(fn.Type(), "Promise")) != k {
		return ""
	}
	return k
}
func (b taskBlock) parameters(fn *ast.Node) bool {
	ps := fn.Parameters()
	k := taskSignature(fn)
	if k == "" || len(ps) > 3 || b.vars[k] != 0 || !b.bind(ps[0].Name(), taskThunk) {
		return false
	}
	b.param = k
	b.self = fn.Parent.Name().Text()
	b.arity = len(ps)
	// A mutable capture may change before the callback runs.
	for name := range b.mutable {
		b.vars[name] = taskNumber | taskOptional
	}
	for i, p := range ps[1:] {
		if !errorParameter(p) || p.QuestionToken() == nil || p.Initializer() != nil || p.Type() == nil {
			return false
		}
		if i == 0 {
			if simpleTypeName(taskArg(p.Type(), "Promise")) != k || !b.bind(p.Name(), taskPromise|taskOptional) {
				return false
			}
		} else {
			t := p.Type()
			if !ast.IsFunctionTypeNode(t) || t.TypeParameterList() != nil || len(t.Parameters()) != 1 || t.Type().Kind != ast.KindVoidKeyword {
				return false
			}
			a := t.Parameters()[0]
			if !plainParameter(a) || !localIdentifier(a.Name()) || a.Initializer() != nil || simpleTypeName(a.Type()) != k || !b.bind(p.Name(), taskResolve|taskOptional) {
				return false
			}
		}
	}
	return b.block(fn.Body(), 0)
}

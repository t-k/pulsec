package main

import (
	"maps"
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/core"
)

// Primitive unions are represented by bit sets. Zero means that we could
// not prove a type, so it must never satisfy an assignment.
type localType uint64

const (
	localString localType = 1 << iota
	localNumber
	localBoolean
	localUndefined
	localStrings
	localRegex
	localMatch
	localObject
	localOptional
	localNull
	localVoid
	localLeaf
	localList
	localMapper
	localVisitor
	localOpaque
	localRuntime
	localStringTable
)

func (v localType) fits(w localType) bool { return verifiedFits(uint64(v), uint64(w)) }
func (v localType) join(w localType) localType {
	return localType(verifiedJoin(uint64(v), uint64(w)))
}
func (v localType) intersect(w localType) localType {
	return localType(verifiedIntersect(uint64(v), uint64(w)))
}
func (v localType) exclude(w localType) localType {
	return localType(verifiedExclude(uint64(v), uint64(w)))
}
func (v localType) disjoint(w localType) bool { return verifiedDisjoint(uint64(v), uint64(w)) }
func (v localType) branchJoin(test localType, yes, no bool) localType {
	return localType(verifiedJoinReachable(uint64(v), uint64(test), yes, no))
}
func (v localType) coalesce(nullish, fallback localType) localType {
	return localType(verifiedCoalesceNullish(uint64(v), uint64(nullish), uint64(fallback)))
}

type localFields map[string]localType
type localFunction struct {
	node          *ast.Node
	param, result localType
	fields        localFields
	rest          bool
}
type localProgram struct {
	tree      string
	links     classLinks
	file      *ast.SourceFile
	globals   *globalValues
	target    core.ScriptTarget
	aliases   map[string]localFields
	functions map[string]localFunction
}

func localAnnotation(n *ast.Node) localType {
	if n == nil {
		return 0
	}
	switch n.Kind {
	case ast.KindLiteralType:
		if n.AsLiteralTypeNode().Literal.Kind == ast.KindNullKeyword {
			return localNull
		}
	case ast.KindStringKeyword:
		return localString
	case ast.KindBooleanKeyword:
		return localBoolean
	case ast.KindNumberKeyword:
		return localNumber
	case ast.KindUndefinedKeyword:
		return localUndefined
	case ast.KindArrayType:
		if n.AsArrayTypeNode().ElementType.Kind == ast.KindStringKeyword {
			return localStrings
		}
	case ast.KindUnionType:
		var result localType
		for _, part := range n.AsUnionTypeNode().Types.Nodes {
			kind := localAnnotation(part)
			if kind == 0 {
				return 0
			}
			result |= kind
		}
		return result
	}
	return 0
}

func (p localProgram) object(n *ast.Node) localFields {
	if fields := p.aliases[simpleTypeName(n)]; fields != nil {
		return fields
	}
	if !ast.IsTypeReferenceNode(n) || !hasName(n.AsTypeReferenceNode().TypeName, "Omit") || len(n.TypeArguments()) != 2 || p.file.Locals["Omit"] != nil || !p.globals.unmodified("Omit") || !p.globals.unmodified("Pick") || !p.globals.unmodified("Exclude") {
		return nil
	}
	fields := p.aliases[simpleTypeName(n.TypeArguments()[0])]
	key := n.TypeArguments()[1]
	if key.Kind != ast.KindLiteralType || !ast.IsStringLiteral(key.AsLiteralTypeNode().Literal) {
		return nil
	}
	fields = maps.Clone(fields)
	delete(fields, key.AsLiteralTypeNode().Literal.Text())
	return fields
}

func (p localProgram) alias(n *ast.Node) bool {
	if n.Modifiers() != nil || n.TypeParameterList() != nil || n.Type().Kind != ast.KindTypeLiteral || !validBinding(n.Name().Text()) {
		return false
	}
	key := n.Name().Text()
	if p.aliases[key] != nil {
		return false
	}
	fields := primitiveFields(n.Type())
	if len(fields) == 0 {
		return false
	}
	p.aliases[key] = fields
	return true
}

func primitiveFields(n *ast.Node) localFields {
	fields := localFields{}
	for _, m := range n.Members() {
		if !ast.IsPropertySignatureDeclaration(m) || m.Modifiers() != nil || m.Initializer() != nil || !ast.IsIdentifier(m.Name()) {
			return nil
		}
		k := m.Name().Text()
		kind := localAnnotation(m.Type())
		if fields[k] != 0 || kind == 0 || strings.HasPrefix(k, "__") {
			return nil
		}
		if m.QuestionToken() != nil {
			kind |= localUndefined | localOptional
		}
		fields[k] = kind
	}
	return fields
}

func (p localProgram) signature(n *ast.Node) bool {
	if !ast.IsVariableStatement(n) || !onlyModifier(n, ast.KindExportKeyword) {
		return false
	}
	list := n.AsVariableStatement().DeclarationList
	ds := list.AsVariableDeclarationList().Declarations.Nodes
	if list.Flags&ast.NodeFlagsBlockScoped != ast.NodeFlagsConst || len(ds) != 1 {
		return false
	}
	d := ds[0]
	if !ast.IsIdentifier(d.Name()) || !validBinding(d.Name().Text()) || d.Type() != nil || d.AsVariableDeclaration().ExclamationToken != nil {
		return false
	}
	key := d.Name().Text()
	fn := d.Initializer()
	if p.functions[key].node != nil || p.aliases[key] != nil || fn == nil {
		return false
	}
	if p.tree != "" && ast.IsObjectLiteralExpression(fn) {
		return p.functionRecord(fn)
	}
	if !ast.IsArrowFunction(fn) || fn.Modifiers() != nil || fn.TypeParameterList() != nil || len(fn.Parameters()) > 1 {
		return false
	}
	if len(fn.Parameters()) == 0 {
		p.functions[key] = localFunction{node: fn}
		return true
	}
	arg := fn.Parameters()[0]
	if !ast.IsIdentifier(arg.Name()) || arg.Modifiers() != nil || arg.QuestionToken() != nil || arg.Initializer() != nil || arg.Type() == nil {
		return false
	}
	sig := localFunction{node: fn, param: p.annotation(arg.Type()), result: p.annotation(fn.Type()), rest: arg.AsParameterDeclaration().DotDotDotToken != nil}
	if sig.result == 0 || sig.rest && (sig.param != localStrings || fn.ParameterList().HasTrailingComma()) {
		return false
	}
	if sig.param == 0 {
		sig.fields = p.object(arg.Type())
		if len(sig.fields) == 0 {
			return false
		}
		sig.param = localObject
	}
	p.functions[key] = sig
	return true
}

// Collect explicit return types before checking bodies, so calls can refer
// to a later declaration without executing or rechecking the callee.
func localFlowModule(links classLinks, names standardNames) bool {
	f, target := links.home, links.program.Options().GetEmitScriptTarget()
	nodes := f.Statements.Nodes
	if len(nodes) == 1 && len(f.CommentDirectives) == 1 && ast.IsVariableStatement(nodes[0]) {
		return lazyProbe(links, names, nodes[0])
	}
	if len(nodes) == 1 && ast.IsFunctionDeclaration(nodes[0]) {
		return localProbe(links, names, nodes[0])
	}
	if len(nodes) == 0 || len(nodes) > 64 || len(f.Imports()) > 1 || !ast.IsVariableStatement(nodes[len(nodes)-1]) || !names.exclude || names.globals == nil || target < core.ScriptTargetES2015 || len(f.Text()) > 1<<16 || !strings.Contains(f.Text(), "=>") || len(f.Diagnostics()) != 0 || len(f.CommentDirectives) != 0 || len(f.DiagnosticDirectives()) != 0 || strings.Contains(f.Text(), "///") || strings.Contains(f.Text(), "@jsx") {
		return false
	}
	for _, key := range []string{"Array", "String", "RegExp", "RegExpMatchArray"} {
		if !names.globals.unmodified(key) {
			return false
		}
	}
	if len(nodes) == 6 && ast.IsExportDeclaration(nodes[2]) && len(f.Imports()) == 0 {
		return stringTable(localProgram{links: links, file: f, globals: names.globals, target: target}, nodes)
	}
	if ast.IsImportDeclaration(nodes[0]) {
		links.used = map[string]bool{}
		if !links.imports(nodes[:1]) {
			return false
		}
		nodes = nodes[1:]
	}
	p := localProgram{"", links, f, names.globals, target, map[string]localFields{}, map[string]localFunction{}}
	if len(links.used) == 1 && f.Statements.Nodes[0].AsImportDeclaration().ImportClause.AsImportClause().PhaseModifier == ast.KindTypeKeyword {
		for key := range links.used {
			if !p.recursiveArray(key) {
				return false
			}
			p.tree = key
			links.used[key] = false
		}
	}
	for _, n := range nodes {
		if ast.IsTypeAliasDeclaration(n) {
			if !p.alias(n) {
				return false
			}
		} else if !p.signature(n) {
			return false
		}
	}
	used := map[string]bool{}
	for _, sig := range p.functions {
		b := localBlock{program: p, vars: map[string]*localBinding{}, result: sig.result}
		if sig.param == 0 {
			if !b.nullObject(sig.node) {
				return false
			}
			continue
		}
		param := sig.node.Parameters()[0]
		if !b.bind(param.Name(), &localBinding{kind: sig.param, fields: sig.fields, wide: true}) {
			return false
		}
		if body := sig.node.Body(); ast.IsBlock(body) {
			if !b.block(body, true) {
				return false
			}
		} else if !b.expr(body, 0).fits(sig.result) {
			return false
		}
		if sig.fields != nil {
			name := simpleTypeName(param.Type())
			if name == "" {
				name = simpleTypeName(param.Type().TypeArguments()[0])
			}
			used[name] = true
		}
		if !b.usedSince(nil) {
			return false
		}
	}
	for _, ok := range links.used {
		if !ok {
			return false
		}
	}
	return len(used) == len(p.aliases)
}

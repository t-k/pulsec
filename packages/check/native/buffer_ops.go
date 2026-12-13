package main

import (
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/scanner"
)

func byteDirectives(f *ast.SourceFile) bool {
	if !strings.Contains(f.Text(), "@ts-") {
		return len(f.CommentDirectives) == 0
	}
	if len(f.CommentDirectives) == 0 || strings.Count(f.Text(), "@ts-") != len(f.CommentDirectives) {
		return false
	}
	for _, d := range f.CommentDirectives {
		if d.Kind != ast.CommentDirectiveKindIgnore {
			return false
		}
	}
	return true
}

// A one-line suppression applies only to the following line. Still check
// the operands and require every reference in the expression to resolve.
func (b byteBlock) ignored(n *ast.Node) bool {
	f := b.scope.links.home
	start := scanner.GetTokenPosOfNode(n, f, false)
	text := f.Text()
	if strings.ContainsAny(text[start:n.End()], "\r\n\u2028\u2029") {
		return false
	}
	for _, d := range f.CommentDirectives {
		if d.Loc.End() > start {
			continue
		}
		gap := text[d.Loc.End():start]
		if strings.Count(gap, "\n") == 1 && !strings.ContainsAny(gap, "\u2028\u2029\r") {
			return true
		}
	}
	return false
}

func (s byteScope) addCodec(stmt, d *ast.Node) bool {
	key := d.Name().Text()
	name := simpleTypeName(d.Type())
	e := d.Initializer()
	if !onlyModifier(stmt, ast.KindExportKeyword) || !s.available(key) || !ast.IsNewExpression(e) || !hasName(e.Expression(), name) || e.TypeArgumentList() != nil || !s.globals.constructible(name) {
		return false
	}
	var kind localType
	switch name {
	case "TextEncoder":
		if len(e.Arguments()) != 0 {
			return false
		}
		kind = byteEncoder
	case "TextDecoder":
		if !s.globals.unmodified("AllowSharedBufferSource") {
			return false
		}
		if len(e.Arguments()) != 0 {
			if len(e.Arguments()) != 2 || !ast.IsStringLiteral(e.Arguments()[0]) || !s.globals.unmodified("TextDecoderOptions") {
				return false
			}
			b := byteBlock{scope: s}
			if !objectFits(e.Arguments()[1], localFields{"fatal": localBoolean, "ignoreBOM": localBoolean | localOptional}, 0, b.expr) {
				return false
			}
		}
		kind = byteDecoder
	default:
		return false
	}
	s.values[key] = &localBinding{kind: kind, used: true}
	return true
}

func (s byteScope) addNumber(key string, n *ast.Node) bool {
	if !ast.IsBinaryExpression(n) {
		return false
	}
	x := n.AsBinaryExpression()
	if !ast.IsNumericLiteral(x.Left) || !ast.IsNumericLiteral(x.Right) || x.OperatorToken.Kind != ast.KindAsteriskToken && byteOperator(x.OperatorToken.Kind, localNumber, localNumber) != localNumber {
		return false
	}
	s.values[key] = &localBinding{kind: localNumber}
	return true
}

func byteOperator(op ast.Kind, a, c localType) localType {
	if a != localNumber || c != localNumber {
		return 0
	}
	switch op {
	case ast.KindCaretToken, ast.KindMinusToken, ast.KindPlusToken, ast.KindSlashToken, ast.KindPercentToken, ast.KindGreaterThanGreaterThanGreaterThanToken, ast.KindAmpersandToken, ast.KindAsteriskAsteriskToken:
		return localNumber
	case ast.KindGreaterThanToken, ast.KindGreaterThanEqualsToken, ast.KindLessThanToken, ast.KindLessThanEqualsToken:
		return localBoolean
	}
	return 0
}

func (s byteScope) bufferFunction(fn *ast.Node) bool {
	if fn.TypeParameterList() != nil || fn.Body() == nil || len(fn.Parameters()) == 0 || len(fn.Parameters()) > 4 || !s.globals.array2022 {
		return false
	}
	sig := byteSignature{fn: fn, required: len(fn.Parameters())}
	key := fn.Name().Text()
	if fn.Modifiers() == nil {
		if fn.Type() != nil {
			return false
		}
		sig.result = localVoid
	} else if onlyModifier(fn, ast.KindExportKeyword) {
		sig.result = byteAnnotation(fn.Type())
		if sig.result == 0 {
			return false
		}
	} else {
		mods := fn.Modifiers().Nodes
		t := fn.Type()
		if len(mods) != 2 || mods[0].Kind != ast.KindExportKeyword || mods[1].Kind != ast.KindAsyncKeyword || t == nil || !ast.IsTypeReferenceNode(t) || !hasName(t.AsTypeReferenceNode().TypeName, "Promise") || len(t.TypeArguments()) != 1 || !s.globals.unmodified("Promise") {
			return false
		}
		sig.result = byteAnnotation(t.TypeArguments()[0])
		if sig.result == 0 {
			return false
		}
		sig.async = true
	}
	for i, p := range fn.Parameters() {
		if !localIdentifier(p.Name()) || p.Modifiers() != nil {
			return false
		}
		kind := byteAnnotation(p.Type())
		if p.Type() != nil && p.Type().Kind == ast.KindNumberKeyword {
			kind = localNumber
		}
		switch {
		case p.AsParameterDeclaration().DotDotDotToken != nil:
			if len(fn.Parameters()) != 1 || fn.ParameterList().HasTrailingComma() || p.QuestionToken() != nil || p.Initializer() != nil || p.Type() == nil || !ast.IsArrayTypeNode(p.Type()) || simpleTypeName(p.Type().AsArrayTypeNode().ElementType) != "Uint8Array" {
				return false
			}
			kind = byteBatch
		case p.Initializer() != nil:
			if i != len(fn.Parameters())-1 || p.Type() != nil || p.QuestionToken() != nil || p.Initializer().Kind != ast.KindFalseKeyword {
				return false
			}
			kind = localBoolean
			sig.required = i
		case p.QuestionToken() != nil:
			if i != len(fn.Parameters())-1 || kind != localNumber {
				return false
			}
			kind = kind.join(localUndefined)
			sig.required = i
		}
		if kind == 0 {
			return false
		}
		sig.params = append(sig.params, kind)
	}
	if sig.result == localVoid {
		s.constants[key] = false
	}
	s.functions[key] = sig
	return true
}

func (b byteBlock) invoke(sig byteSignature, args []*ast.Node, depth int) localType {
	if sig.async || len(args) < sig.required || len(args) > len(sig.params) || sig.params[0] == byteBatch {
		return 0
	}
	for i, a := range args {
		if !b.expr(a, depth+1).fits(sig.params[i]) {
			return 0
		}
	}
	if ast.IsArrowFunction(sig.fn) {
		key := sig.fn.Parent.Name().Text()
		if _, private := b.scope.constants[key]; private && key != b.owner {
			b.scope.constants[key] = true
		}
	} else if sig.result == localVoid {
		key := sig.fn.Name().Text()
		if key != b.owner {
			b.scope.constants[key] = true
		}
	}
	return sig.result
}

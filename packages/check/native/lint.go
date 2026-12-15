package main

import (
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/bundled"
	"github.com/microsoft/typescript-go/internal/checker"
)

// lintFile is read-only. Its caller owns the file-specific checker for this traversal.
func lintFile(c *checker.Checker, file *ast.SourceFile, debugger, floating bool, report func(node *ast.Node, rule, message string)) {
	walkRules(func() *checker.Checker { return c }, lintOptions{}, file, debugger, floating, report)
}

func walkRules(acquire func() *checker.Checker, fast lintOptions, file *ast.SourceFile, debugger, floating bool, report func(node *ast.Node, rule, message string)) {
	if !floating && (!debugger || !strings.Contains(file.Text(), "debugger")) {
		return
	}
	var visit ast.Visitor
	visit = func(node *ast.Node) bool {
		switch node.Kind {
		case ast.KindDebuggerStatement:
			if debugger {
				report(node, "no-debugger", "Unexpected debugger statement.")
			}
		case ast.KindExpressionStatement:
			if floating && floatingPromise(acquire, fast, node.AsExpressionStatement().Expression) {
				report(node, "no-floating-promises", "Handle this promise or explicitly discard it with void.")
			}
		}
		return node.ForEachChild(visit)
	}
	file.ForEachChild(visit)
}

// Match structural thenables as well as lib.d.ts Promise instances. Check
// each union constituent because a nullable promise can still be dropped.
func lintThenable(c *checker.Checker, node *ast.Node, t *checker.Type) bool {
	if t.IsUnion() {
		for _, part := range t.Types() {
			if lintThenable(c, node, part) {
				return true
			}
		}
		return false
	}
	if t.Flags()&(checker.TypeFlagsAnyOrUnknown|checker.TypeFlagsNever|checker.TypeFlagsVoid|checker.TypeFlagsNullable) != 0 {
		return false
	}
	symbol := c.GetPropertyOfType(t, "then")
	if symbol == nil {
		return false
	}
	for _, sig := range c.GetCallSignatures(c.GetTypeOfSymbolAtLocation(symbol, node)) {
		params := sig.Parameters()
		if len(params) != 0 {
			handler := c.GetNonNullableType(c.GetTypeOfSymbolAtLocation(params[0], node))
			if len(c.GetCallSignatures(handler)) > 0 {
				return true
			}
		}
	}
	return false
}

func lintPromiseCollection(c *checker.Checker, node *ast.Node, t *checker.Type) bool {
	if t.IsUnion() {
		for _, part := range t.Types() {
			if lintPromiseCollection(c, node, part) {
				return true
			}
		}
		return false
	}
	if c.IsArrayType(t) || t.IsTupleType() {
		for _, element := range c.GetTypeArguments(t) {
			if lintThenable(c, node, element) {
				return true
			}
		}
	}
	return false
}

func floatingPromise(acquire func() *checker.Checker, fast lintOptions, node *ast.Node) bool {
	node = ast.SkipParentheses(node)
	switch node.Kind {
	case ast.KindVoidExpression, ast.KindTypeOfExpression, ast.KindDeleteExpression,
		ast.KindNullKeyword, ast.KindTrueKeyword, ast.KindFalseKeyword, ast.KindNumericLiteral,
		ast.KindBigIntLiteral, ast.KindStringLiteral, ast.KindNoSubstitutionTemplateLiteral:
		return false
	case ast.KindBinaryExpression:
		expr := node.AsBinaryExpression()
		op := expr.OperatorToken.Kind
		if ast.IsAssignmentOperator(op) {
			return false
		}
		switch op {
		case ast.KindCommaToken, ast.KindBarBarToken, ast.KindAmpersandAmpersandToken, ast.KindQuestionQuestionToken:
			return floatingPromise(acquire, fast, expr.Left) || floatingPromise(acquire, fast, expr.Right)
		}
	case ast.KindConditionalExpression:
		expr := node.AsConditionalExpression()
		return floatingPromise(acquire, fast, expr.WhenTrue) || floatingPromise(acquire, fast, expr.WhenFalse)
	}
	if fast.syntax && plainExpression(node) {
		return false
	}
	c := acquire()
	if fast.calls && ast.IsCallExpression(node) && plainReturn(c, node, fast.syntax) {
		return false
	}
	t := c.GetTypeAtLocation(node)
	if lintPromiseCollection(c, node, t) {
		return true
	}
	if !lintThenable(c, node, t) {
		return false
	}
	if !ast.IsCallExpression(node) {
		return true
	}
	call := node.AsCallExpression()
	if !ast.IsPropertyAccessExpression(call.Expression) {
		return true
	}
	method := call.Expression.AsPropertyAccessExpression()
	name := call.Expression.Name().Text()
	handler := 0
	switch name {
	case "then":
		handler = 1
	case "catch", "finally":
	default:
		return true
	}
	receiver := method.Expression
	if !lintThenable(c, receiver, c.GetTypeAtLocation(receiver)) {
		return true
	}
	if name == "finally" {
		return floatingPromise(acquire, fast, receiver)
	}
	args := node.Arguments()
	return len(args) <= handler || len(c.GetCallSignatures(c.GetTypeAtLocation(args[handler]))) == 0
}

// 引数推論で型引数が変わっても、プリミティブや非thenableなクラス・インターフェイスの戻り値は変わらない。
// 全オーバーロードで戻り値が非thenableと確定するときだけ呼び出し引数の型解決を省く。
func plainReturn(c *checker.Checker, callNode *ast.Node, allowSyntax bool) bool {
	callee := callNode.AsCallExpression().Expression
	if !ast.IsIdentifier(callee) && !ast.IsPropertyAccessExpression(callee) {
		return false
	}
	if ast.IsPropertyAccessExpression(callee) && fastContextualCallReturn(c, callee) {
		return true
	}
	t := c.GetTypeAtLocation(callee)
	if t.Flags()&checker.TypeFlagsObject == 0 {
		return false
	}
	sigs := c.GetCallSignatures(t)
	if len(sigs) == 0 {
		return false
	}
	if len(sigs) == 1 && len(callNode.TypeArguments()) == 0 && sigs[0].Target() == nil && sigs[0].Declaration() != nil && len(sigs[0].TypeParameters()) == len(sigs[0].Declaration().TypeParameters()) {
		if idx, ok := identityReturnParamIndex(sigs[0].Declaration()); ok {
			args := callNode.Arguments()
			if idx < len(args) {
				hasSpread := false
				for i := 0; i <= idx; i++ {
					if args[i].Kind == ast.KindSpreadElement {
						hasSpread = true
						break
					}
				}
				if !hasSpread {
					arg := args[idx]
					if allowSyntax && plainExpression(arg) {
						return true
					}
					if ft := fastContextualExprType(c, arg, 0); ft != nil && isNonThenableReturnType(c, ft) {
						return true
					}
					at := c.GetTypeAtLocation(arg)
					if !lintThenable(c, arg, at) && !lintPromiseCollection(c, arg, at) {
						return true
					}
				}
			}
		}
	}
	for _, sig := range sigs {
		d := sig.Declaration()
		if d == nil || !hasExplicitReturnType(d) {
			return false
		}
		if !isNonThenableReturnType(c, c.GetReturnTypeOfSignature(sig)) {
			return false
		}
	}
	return true
}

func identityReturnParamIndex(d *ast.Node) (int, bool) {
	if d == nil {
		return -1, false
	}
	var ret *ast.Node
	switch d.Kind {
	case ast.KindFunctionDeclaration:
		ret = d.AsFunctionDeclaration().Type
	case ast.KindMethodSignature:
		ret = d.AsMethodSignatureDeclaration().Type
	case ast.KindMethodDeclaration:
		ret = d.AsMethodDeclaration().Type
	case ast.KindArrowFunction:
		ret = d.AsArrowFunction().Type
	case ast.KindFunctionExpression:
		ret = d.AsFunctionExpression().Type
	default:
		return -1, false
	}
	if ret == nil || ret.Kind != ast.KindTypeReference || !ast.IsIdentifier(ret.AsTypeReferenceNode().TypeName) || len(ret.TypeArguments()) != 0 {
		return -1, false
	}
	tpName := ret.AsTypeReferenceNode().TypeName.Text()
	isTP := false
	for _, tp := range d.TypeParameters() {
		if tp.Name().Text() == tpName {
			isTP = true
			break
		}
	}
	if !isTP {
		return -1, false
	}
	idx := -1
	argIdx := 0
	for i, p := range d.Parameters() {
		pd := p.AsParameterDeclaration()
		if i == 0 && pd.Name() != nil && (pd.Name().Kind == ast.KindThisKeyword || (ast.IsIdentifier(pd.Name()) && pd.Name().Text() == "this")) {
			if pd.Type != nil && nodeMentionsIdent(pd.Type, tpName) {
				return -1, false
			}
			continue
		}
		if pd.DotDotDotToken != nil || pd.Type == nil {
			if pd.Type != nil && nodeMentionsIdent(pd.Type, tpName) {
				return -1, false
			}
			argIdx++
			continue
		}
		if pd.Type.Kind == ast.KindTypeReference && ast.IsIdentifier(pd.Type.AsTypeReferenceNode().TypeName) && pd.Type.AsTypeReferenceNode().TypeName.Text() == tpName && len(pd.Type.TypeArguments()) == 0 {
			if idx != -1 {
				return -1, false
			}
			idx = argIdx
		} else if nodeMentionsIdent(pd.Type, tpName) {
			return -1, false
		}
		argIdx++
	}
	return idx, idx >= 0
}

func nodeMentionsIdent(n *ast.Node, name string) bool {
	found := false
	var scan func(*ast.Node)
	scan = func(cur *ast.Node) {
		if cur == nil || found {
			return
		}
		if ast.IsIdentifier(cur) && cur.Text() == name {
			found = true
			return
		}
		cur.ForEachChild(func(ch *ast.Node) bool {
			scan(ch)
			return found
		})
	}
	scan(n)
	return found
}

func hasExplicitReturnType(d *ast.Node) bool {
	switch d.Kind {
	case ast.KindFunctionDeclaration:
		return d.AsFunctionDeclaration().Type != nil
	case ast.KindMethodSignature:
		return d.AsMethodSignatureDeclaration().Type != nil
	case ast.KindMethodDeclaration:
		return d.AsMethodDeclaration().Type != nil
	case ast.KindArrowFunction:
		return d.AsArrowFunction().Type != nil
	case ast.KindFunctionExpression:
		return d.AsFunctionExpression().Type != nil
	case ast.KindFunctionType:
		return d.AsFunctionTypeNode().Type != nil
	case ast.KindCallSignature:
		return d.AsCallSignatureDeclaration().Type != nil
	}
	return false
}

const nonBoxedPlainFlags = checker.TypeFlagsAnyOrUnknown |
	checker.TypeFlagsVoid |
	checker.TypeFlagsUndefined |
	checker.TypeFlagsNull |
	checker.TypeFlagsNever

const boxedPrimitiveFlags = checker.TypeFlagsBooleanLike |
	checker.TypeFlagsNumberLike |
	checker.TypeFlagsStringLike |
	checker.TypeFlagsBigIntLike |
	checker.TypeFlagsESSymbolLike

func isNonThenableReturnType(c *checker.Checker, r *checker.Type) bool {
	if r == nil {
		return false
	}
	if r.IsUnion() {
		for _, part := range r.Types() {
			if !isNonThenableReturnType(c, part) {
				return false
			}
		}
		return true
	}
	if r.Flags()&nonBoxedPlainFlags != 0 {
		return true
	}
	if r.Flags()&boxedPrimitiveFlags != 0 {
		return c.GetPropertyOfType(r, "then") == nil
	}
	if r.Flags()&checker.TypeFlagsObject == 0 || c.IsArrayType(r) || r.IsTupleType() {
		return false
	}
	target := r
	if r.ObjectFlags()&checker.ObjectFlagsReference != 0 {
		target = r.Target()
	}
	if target == nil || target.ObjectFlags()&checker.ObjectFlagsClassOrInterface == 0 || c.GetPropertyOfType(r, "then") != nil {
		return false
	}
	return true
}

// fastContextualCallReturn checks if `callee` (`base.method`) resolves via fast contextual
// type lookup (avoiding full enclosing generic call / mapped-type expansion) to a callable
// whose signatures all have explicit non-thenable return types.
func fastContextualCallReturn(c *checker.Checker, callee *ast.Node) bool {
	pa := callee.AsPropertyAccessExpression()
	recvType := fastContextualExprType(c, pa.Expression, 0)
	if recvType == nil || recvType.Flags()&checker.TypeFlagsObject == 0 {
		return false
	}
	calledSym := c.GetPropertyOfType(recvType, callee.Name().Text())
	if calledSym == nil {
		return false
	}
	calledType := c.GetTypeOfSymbolAtLocation(calledSym, callee)
	if calledType == nil || calledType.Flags()&checker.TypeFlagsObject == 0 {
		return false
	}
	calledSigs := c.GetCallSignatures(calledType)
	if len(calledSigs) == 0 {
		return false
	}
	for _, cs := range calledSigs {
		cd := cs.Declaration()
		if cd == nil || !hasExplicitReturnType(cd) {
			return false
		}
		rt := c.GetReturnTypeOfSignature(cs)
		if isNonThenableReturnType(c, rt) {
			continue
		}
		if rt != nil && rt.Flags()&checker.TypeFlagsTypeParameter != 0 && isThisReturnDecl(cd) && isNonThenableReturnType(c, recvType) {
			continue
		}
		return false
	}
	return true
}

// fastContextualExprType resolves the type of an expression rooted at an unannotated
// contextual callback/object-method parameter without triggering full type-checking of
// the enclosing generic call expression.
func fastContextualExprType(c *checker.Checker, expr *ast.Node, depth int) *checker.Type {
	if expr == nil || depth > 8 {
		return nil
	}
	expr = ast.SkipParentheses(expr)
	switch expr.Kind {
	case ast.KindPropertyAccessExpression:
		pa := expr.AsPropertyAccessExpression()
		base := fastContextualExprType(c, pa.Expression, depth+1)
		if base == nil {
			return nil
		}
		if base.Flags()&checker.TypeFlagsTypeParameter != 0 {
			base = c.GetBaseConstraintOfType(base)
		}
		if base == nil || base.Flags()&checker.TypeFlagsObject == 0 {
			return nil
		}
		sym := c.GetPropertyOfType(base, expr.Name().Text())
		if sym == nil {
			return nil
		}
		return c.GetTypeOfSymbolAtLocation(sym, expr)
	case ast.KindIdentifier:
		return fastContextualParamType(c, expr, depth)
	}
	return nil
}

func fastContextualParamType(c *checker.Checker, ident *ast.Node, depth int) *checker.Type {
	paramName := ident.Text()
	identSym := c.GetSymbolAtLocation(ident)
	if identSym == nil {
		return nil
	}
	var fnNode *ast.Node
	var paramNode *ast.Node
	paramIdx := -1
	for cur := ident.Parent; cur != nil; cur = cur.Parent {
		switch cur.Kind {
		case ast.KindFunctionDeclaration, ast.KindGetAccessor, ast.KindSetAccessor, ast.KindConstructor:
			return nil
		case ast.KindArrowFunction, ast.KindFunctionExpression, ast.KindMethodDeclaration:
			argPos := 0
			for i, p := range cur.Parameters() {
				pd := p.AsParameterDeclaration()
				if i == 0 && pd.Name() != nil && (pd.Name().Kind == ast.KindThisKeyword || (ast.IsIdentifier(pd.Name()) && pd.Name().Text() == "this")) {
					continue
				}
				if pd.DotDotDotToken != nil || pd.Name() == nil || !ast.IsIdentifier(pd.Name()) {
					argPos++
					continue
				}
				if pd.Name().Text() == paramName {
					if pd.Type != nil {
						return nil // Annotated parameter: normal checker path is already fast.
					}
					fnNode = cur
					paramNode = p
					paramIdx = argPos
					break
				}
				argPos++
			}
			if fnNode != nil {
				break
			}
			// Continue outward only if the inner function didn't shadow paramName.
			if cur.Kind == ast.KindMethodDeclaration {
				return nil
			}
		}
		if fnNode != nil {
			break
		}
	}
	if fnNode == nil || paramNode == nil || paramIdx < 0 || fnNode.Parent == nil {
		return nil
	}
	// Ensure ident actually resolves to this parameter symbol (not a shadowed inner binding).
	paramSym := c.GetSymbolAtLocation(paramNode.Name())
	if paramSym == nil || paramSym != identSym {
		return nil
	}
	// Bail out if the parameter may be narrowed or reassigned anywhere in fnNode's body.
	if paramMayBeNarrowedOrReassigned(fnNode.Body(), ident, paramName) {
		return nil
	}
	// Case 1: Arrow/FunctionExpression assigned to `lhs = (p0, p1) => ...`
	if (fnNode.Kind == ast.KindArrowFunction || fnNode.Kind == ast.KindFunctionExpression) &&
		fnNode.Parent.Kind == ast.KindBinaryExpression &&
		fnNode.Parent.AsBinaryExpression().OperatorToken.Kind == ast.KindEqualsToken &&
		fnNode.Parent.AsBinaryExpression().Right == fnNode {
		lhsType := fastContextualExprType(c, fnNode.Parent.AsBinaryExpression().Left, depth+1)
		if lhsType == nil || lhsType.Flags()&checker.TypeFlagsObject == 0 {
			return nil
		}
		sigs := c.GetCallSignatures(lhsType)
		if len(sigs) != 1 {
			return nil
		}
		sp := sigs[0].Parameters()
		if paramIdx >= len(sp) {
			return nil
		}
		pt := c.GetTypeOfSymbolAtLocation(sp[paramIdx], fnNode)
		if pt != nil && pt.Flags()&checker.TypeFlagsTypeParameter != 0 {
			pt = c.GetBaseConstraintOfType(pt)
		}
		return pt
	}
	// Case 2: Arrow/FunctionExpression passed as an argument to `fn<T>(..., (p0, ...) => ...)`
	if (fnNode.Kind == ast.KindArrowFunction || fnNode.Kind == ast.KindFunctionExpression) && ast.IsCallExpression(fnNode.Parent) {
		callNode := fnNode.Parent
		argIdx := -1
		for i, a := range callNode.Arguments() {
			if a.Kind == ast.KindSpreadElement {
				return nil
			}
			if a == fnNode {
				argIdx = i
				break
			}
		}
		if argIdx < 0 {
			return nil
		}
		fnDecl, fnParams, fnTPs, ok := singleCallSigDecl(c, callNode)
		if !ok || len(fnTPs) == 0 {
			return nil
		}
		argParam := valueParamAt(fnParams, argIdx)
		if argParam == nil {
			return nil
		}
		cbTypeNode := argParam.AsParameterDeclaration().Type
		for cbTypeNode != nil && cbTypeNode.Kind == ast.KindParenthesizedType {
			cbTypeNode = cbTypeNode.AsParenthesizedTypeNode().Type
		}
		if cbTypeNode == nil || cbTypeNode.Kind != ast.KindFunctionType {
			return nil
		}
		cbParam := valueParamAt(cbTypeNode.Parameters(), paramIdx)
		if cbParam == nil {
			return nil
		}
		pTypeNode := cbParam.AsParameterDeclaration().Type
		if pTypeNode == nil || pTypeNode.Kind != ast.KindTypeReference || !ast.IsIdentifier(pTypeNode.AsTypeReferenceNode().TypeName) || len(pTypeNode.TypeArguments()) != 0 {
			return nil
		}
		return resolveCallTypeArg(c, callNode, fnDecl, fnParams, argIdx, fnTPs, pTypeNode.AsTypeReferenceNode().TypeName.Text())
	}
	// Case 3: MethodDeclaration inside ObjectLiteralExpression passed to `fn<T>(..., { m(p0) { ... } })`
	if fnNode.Kind == ast.KindMethodDeclaration && fnNode.Parent.Kind == ast.KindObjectLiteralExpression &&
		fnNode.Parent.Parent != nil && ast.IsCallExpression(fnNode.Parent.Parent) {
		objLit := fnNode.Parent
		callNode := objLit.Parent
		argIdx := -1
		for i, a := range callNode.Arguments() {
			if a.Kind == ast.KindSpreadElement {
				return nil
			}
			if a == objLit {
				argIdx = i
				break
			}
		}
		if argIdx < 0 {
			return nil
		}
		fnDecl, fnParams, fnTPs, ok := singleCallSigDecl(c, callNode)
		if !ok || len(fnTPs) == 0 {
			return nil
		}
		argParam := valueParamAt(fnParams, argIdx)
		if argParam == nil {
			return nil
		}
		argParamType := argParam.AsParameterDeclaration().Type
		if argParamType == nil || argParamType.Kind != ast.KindTypeReference {
			return nil
		}
		tr := argParamType.AsTypeReferenceNode()
		trArgs := argParamType.TypeArguments()
		if len(trArgs) != 1 || trArgs[0].Kind != ast.KindTypeReference || !ast.IsIdentifier(trArgs[0].AsTypeReferenceNode().TypeName) {
			return nil
		}
		if !isTransparentMemberWrapper(c, tr.TypeName) {
			return nil
		}
		mName := fnNode.Name()
		if mName == nil || !ast.IsIdentifier(mName) {
			return nil
		}
		targetType := resolveCallTypeArg(c, callNode, fnDecl, fnParams, argIdx, fnTPs, trArgs[0].AsTypeReferenceNode().TypeName.Text())
		if targetType == nil || targetType.Flags()&checker.TypeFlagsObject == 0 {
			return nil
		}
		propSym := c.GetPropertyOfType(targetType, mName.Text())
		if propSym == nil {
			return nil
		}
		propType := c.GetTypeOfSymbolAtLocation(propSym, fnNode)
		if propType == nil || propType.Flags()&checker.TypeFlagsObject == 0 {
			return nil
		}
		propSigs := c.GetCallSignatures(propType)
		if len(propSigs) != 1 {
			return nil
		}
		sigParams := propSigs[0].Parameters()
		if paramIdx >= len(sigParams) {
			return nil
		}
		pt := c.GetTypeOfSymbolAtLocation(sigParams[paramIdx], fnNode)
		if pt != nil && pt.Flags()&checker.TypeFlagsTypeParameter != 0 {
			pt = c.GetBaseConstraintOfType(pt)
		}
		return pt
	}
	return nil
}

func singleCallSigDecl(c *checker.Checker, callNode *ast.Node) (*ast.Node, []*ast.Node, []*ast.Node, bool) {
	fnType := c.GetTypeAtLocation(callNode.AsCallExpression().Expression)
	if fnType == nil || fnType.Flags()&checker.TypeFlagsObject == 0 {
		return nil, nil, nil, false
	}
	fnSigs := c.GetCallSignatures(fnType)
	if len(fnSigs) != 1 {
		return nil, nil, nil, false
	}
	fnDecl := fnSigs[0].Declaration()
	if fnDecl == nil {
		return nil, nil, nil, false
	}
	return fnDecl, fnDecl.Parameters(), fnDecl.TypeParameters(), true
}

func resolveCallTypeArg(c *checker.Checker, callNode, fnDecl *ast.Node, fnParams []*ast.Node, curArgIdx int, fnTPs []*ast.Node, tpName string) *checker.Type {
	tpIdx := -1
	for i, tp := range fnTPs {
		if tp.Name().Text() == tpName {
			tpIdx = i
			break
		}
	}
	if tpIdx < 0 {
		return nil
	}
	var taNode *ast.Node
	if typeArgs := callNode.TypeArguments(); tpIdx < len(typeArgs) {
		taNode = typeArgs[tpIdx]
	} else if callNode.Parent != nil && callNode.Parent.Kind == ast.KindVariableDeclaration {
		// Only recover T from contextual variable type `const X: Ret<T> = fn(...)` when no spread
		// arguments are present and no other passed value argument can provide an inference candidate for T.
		callArgs := callNode.Arguments()
		for _, a := range callArgs {
			if a.Kind == ast.KindSpreadElement {
				return nil
			}
		}
		otherProvidesTP := false
		argPos := 0
		for i, p := range fnParams {
			pd := p.AsParameterDeclaration()
			if i == 0 && pd.Name() != nil && (pd.Name().Kind == ast.KindThisKeyword || (ast.IsIdentifier(pd.Name()) && pd.Name().Text() == "this")) {
				continue
			}
			if argPos != curArgIdx && argPos < len(callArgs) {
				if pd.Type != nil && nodeMentionsIdent(pd.Type, tpName) {
					otherProvidesTP = true
					break
				}
			}
			argPos++
		}
		if otherProvidesTP {
			return nil
		}
		// Soundly extract explicit type argument from `const X: Ret<T> = fn(...)` when fn's return type is `Ret<tpName, ...>`
		// and Ret is an interface/class (never a type alias that may drop or contravariantly transform T).
		vdType := callNode.Parent.AsVariableDeclaration().Type
		var fnRet *ast.Node
		if fnDecl.Kind == ast.KindFunctionDeclaration {
			fnRet = fnDecl.AsFunctionDeclaration().Type
		}
		if vdType != nil && vdType.Kind == ast.KindTypeReference && fnRet != nil && fnRet.Kind == ast.KindTypeReference {
			vdSym := c.GetSymbolAtLocation(vdType.AsTypeReferenceNode().TypeName)
			retSym := c.GetSymbolAtLocation(fnRet.AsTypeReferenceNode().TypeName)
			if vdSym != nil && vdSym.Flags&ast.SymbolFlagsAlias != 0 {
				vdSym = c.GetAliasedSymbol(vdSym)
			}
			if retSym != nil && retSym.Flags&ast.SymbolFlagsAlias != 0 {
				retSym = c.GetAliasedSymbol(retSym)
			}
			if vdSym != nil && vdSym == retSym && vdSym.Flags&(ast.SymbolFlagsInterface|ast.SymbolFlagsClass) != 0 {
				retArgs := fnRet.TypeArguments()
				vdArgs := vdType.TypeArguments()
				for i, ra := range retArgs {
					if i < len(vdArgs) && ra.Kind == ast.KindTypeReference && ast.IsIdentifier(ra.AsTypeReferenceNode().TypeName) && ra.AsTypeReferenceNode().TypeName.Text() == tpName && len(ra.TypeArguments()) == 0 {
						taNode = vdArgs[i]
						break
					}
				}
			}
		}
	}
	if taNode == nil || taNode.Kind != ast.KindTypeReference || len(taNode.TypeArguments()) != 0 {
		return nil
	}
	tSym := c.GetSymbolAtLocation(taNode.AsTypeReferenceNode().TypeName)
	if tSym == nil {
		return nil
	}
	if tSym.Flags&ast.SymbolFlagsAlias != 0 {
		tSym = c.GetAliasedSymbol(tSym)
	}
	if tSym == nil || tSym.Flags&(ast.SymbolFlagsInterface|ast.SymbolFlagsClass) == 0 {
		return nil
	}
	for _, decl := range tSym.Declarations {
		if len(decl.TypeParameters()) > 0 {
			return nil
		}
	}
	return c.GetDeclaredTypeOfSymbol(tSym)
}

func valueParamAt(params []*ast.Node, targetIdx int) *ast.Node {
	argPos := 0
	for i, p := range params {
		pd := p.AsParameterDeclaration()
		if i == 0 && pd.Name() != nil && (pd.Name().Kind == ast.KindThisKeyword || (ast.IsIdentifier(pd.Name()) && pd.Name().Text() == "this")) {
			continue
		}
		if argPos == targetIdx {
			return p
		}
		argPos++
	}
	return nil
}

func isThisReturnDecl(d *ast.Node) bool {
	var rt *ast.Node
	switch d.Kind {
	case ast.KindMethodSignature:
		rt = d.AsMethodSignatureDeclaration().Type
	case ast.KindMethodDeclaration:
		rt = d.AsMethodDeclaration().Type
	case ast.KindFunctionDeclaration:
		rt = d.AsFunctionDeclaration().Type
	}
	return rt != nil && rt.Kind == ast.KindThisType
}

// paramMayBeNarrowedOrReassigned conservatively returns true if `paramName` is reassigned,
// referenced inside a control-flow condition / short-circuit expression, or passed/invoked
// in another standalone call statement (which could be an assertion function) in `body`.
func paramMayBeNarrowedOrReassigned(body, ident *ast.Node, paramName string) bool {
	if body == nil {
		return false
	}
	// Find the enclosing CallExpression of `ident` (if any) so we don't flag the call currently being checked.
	var ownCall *ast.Node
	for cur := ident.Parent; cur != nil && cur != body; cur = cur.Parent {
		if ast.IsCallExpression(cur) {
			ownCall = cur
			break
		}
	}
	risky := false
	var walk func(*ast.Node)
	walk = func(n *ast.Node) {
		if n == nil || risky {
			return
		}
		switch n.Kind {
		case ast.KindIfStatement:
			if nodeMentionsIdent(n.AsIfStatement().Expression, paramName) {
				risky = true
				return
			}
		case ast.KindConditionalExpression:
			if nodeMentionsIdent(n.AsConditionalExpression().Condition, paramName) {
				risky = true
				return
			}
		case ast.KindSwitchStatement:
			if nodeMentionsIdent(n.AsSwitchStatement().Expression, paramName) {
				risky = true
				return
			}
		case ast.KindWhileStatement:
			if nodeMentionsIdent(n.AsWhileStatement().Expression, paramName) {
				risky = true
				return
			}
		case ast.KindDoStatement:
			if nodeMentionsIdent(n.AsDoStatement().Expression, paramName) {
				risky = true
				return
			}
		case ast.KindForStatement:
			if nodeMentionsIdent(n.AsForStatement().Condition, paramName) {
				risky = true
				return
			}
		case ast.KindBinaryExpression:
			be := n.AsBinaryExpression()
			op := be.OperatorToken.Kind
			if op == ast.KindAmpersandAmpersandToken || op == ast.KindBarBarToken || op == ast.KindQuestionQuestionToken {
				if nodeMentionsIdent(be.Left, paramName) {
					risky = true
					return
				}
			} else if ast.IsAssignmentOperator(op) {
				lhs := ast.SkipParentheses(be.Left)
				if ast.IsIdentifier(lhs) && lhs.Text() == paramName {
					risky = true
					return
				}
			}
		case ast.KindCallExpression:
			// Standalone call statements (`assertEvil(p.sub);` or `p.narrow();`) can narrow `paramName` or its properties.
			if n != ownCall && n.Parent != nil && n.Parent.Kind == ast.KindExpressionStatement && nodeMentionsIdent(n, paramName) {
				risky = true
				return
			}
		}
		n.ForEachChild(func(ch *ast.Node) bool {
			walk(ch)
			return risky
		})
	}
	walk(body)
	return risky
}

// isTransparentMemberWrapper checks whether a 1-arg type alias preserves member parameter types
// (e.g. Partial<T>, Required<T>, Readonly<T>, or `{ [K in keyof T]?: ... } & ThisType<T>`).
func isTransparentMemberWrapper(c *checker.Checker, typeName *ast.Node) bool {
	if !ast.IsIdentifier(typeName) {
		return false
	}
	sym := c.GetSymbolAtLocation(typeName)
	if sym == nil {
		return false
	}
	if sym.Flags&ast.SymbolFlagsAlias != 0 {
		sym = c.GetAliasedSymbol(sym)
	}
	if sym == nil || len(sym.Declarations) != 1 || sym.Declarations[0].Kind != ast.KindTypeAliasDeclaration {
		return false
	}
	ta := sym.Declarations[0].AsTypeAliasDeclaration()
	tps := sym.Declarations[0].TypeParameters()
	if len(tps) != 1 {
		return false
	}
	tpName := tps[0].Name().Text()
	body := ta.Type
	if body == nil {
		return false
	}
	// Allow `{ [K in keyof T]?: ... } & ThisType<T>`
	if body.Kind == ast.KindIntersectionType {
		var mapped *ast.Node
		for _, part := range body.AsIntersectionTypeNode().Types.Nodes {
			if part.Kind == ast.KindMappedType {
				if mapped != nil {
					return false
				}
				mapped = part
			} else if part.Kind == ast.KindTypeReference && ast.IsIdentifier(part.AsTypeReferenceNode().TypeName) && part.AsTypeReferenceNode().TypeName.Text() == "ThisType" {
				continue
			} else {
				return false
			}
		}
		body = mapped
	}
	if body == nil || body.Kind != ast.KindMappedType {
		return false
	}
	mt := body.AsMappedTypeNode()
	if mt.NameType != nil {
		return false
	}
	if mt.TypeParameter == nil {
		return false
	}
	con := mt.TypeParameter.AsTypeParameterDeclaration().Constraint
	if con == nil || con.Kind != ast.KindTypeOperator || con.AsTypeOperatorNode().Operator != ast.KindKeyOfKeyword {
		return false
	}
	keyTarget := con.AsTypeOperatorNode().Type
	if keyTarget == nil || keyTarget.Kind != ast.KindTypeReference || !ast.IsIdentifier(keyTarget.AsTypeReferenceNode().TypeName) || keyTarget.AsTypeReferenceNode().TypeName.Text() != tpName {
		return false
	}
	kName := mt.TypeParameter.Name().Text()
	return isTransparentMappedValue(mt.Type, tpName, kName)
}

func isTransparentMappedValue(n *ast.Node, tpName, kName string) bool {
	for n != nil && n.Kind == ast.KindParenthesizedType {
		n = n.AsParenthesizedTypeNode().Type
	}
	if n == nil {
		return false
	}
	// Allow `X | undefined`
	if n.Kind == ast.KindUnionType {
		var inner *ast.Node
		for _, part := range n.AsUnionTypeNode().Types.Nodes {
			if part.Kind == ast.KindUndefinedKeyword {
				continue
			}
			if inner != nil {
				return false
			}
			inner = part
		}
		return isTransparentMappedValue(inner, tpName, kName)
	}
	// T[K]
	if isIndexedTK(n, tpName, kName) {
		return true
	}
	// T[K] extends (...args: infer A) => infer R ? (...args: A) => R : T[K]
	if n.Kind == ast.KindConditionalType {
		ct := n.AsConditionalTypeNode()
		if !isIndexedTK(ct.CheckType, tpName, kName) || !isIndexedTK(ct.FalseType, tpName, kName) {
			return false
		}
		if ct.ExtendsType.Kind == ast.KindFunctionType && ct.TrueType.Kind == ast.KindFunctionType {
			extParams := ct.ExtendsType.Parameters()
			trueParams := ct.TrueType.Parameters()
			if len(extParams) == 1 && len(trueParams) == 1 &&
				extParams[0].AsParameterDeclaration().DotDotDotToken != nil &&
				trueParams[0].AsParameterDeclaration().DotDotDotToken != nil {
				et := extParams[0].AsParameterDeclaration().Type
				tt := trueParams[0].AsParameterDeclaration().Type
				if et != nil && et.Kind == ast.KindInferType && tt != nil && tt.Kind == ast.KindTypeReference &&
					ast.IsIdentifier(tt.AsTypeReferenceNode().TypeName) &&
					et.AsInferTypeNode().TypeParameter.Name().Text() == tt.AsTypeReferenceNode().TypeName.Text() {
					return true
				}
			}
		}
	}
	return false
}

func isIndexedTK(n *ast.Node, tpName, kName string) bool {
	if n == nil || n.Kind != ast.KindIndexedAccessType {
		return false
	}
	ia := n.AsIndexedAccessTypeNode()
	return ia.ObjectType != nil && ia.ObjectType.Kind == ast.KindTypeReference &&
		ast.IsIdentifier(ia.ObjectType.AsTypeReferenceNode().TypeName) &&
		ia.ObjectType.AsTypeReferenceNode().TypeName.Text() == tpName &&
		ia.IndexType != nil && ia.IndexType.Kind == ast.KindTypeReference &&
		ast.IsIdentifier(ia.IndexType.AsTypeReferenceNode().TypeName) &&
		ia.IndexType.AsTypeReferenceNode().TypeName.Text() == kName
}

type lintOptions struct {
	calls, syntax bool
}

// 組み込み型にthenが追加され得るプロジェクトでは構文だけで判定しない。
func standardLintGlobals(files []*ast.SourceFile) bool {
	for _, f := range files {
		if !bundled.IsBundled(f.FileName()) && (!ast.IsExternalModule(f) || len(f.ModuleAugmentations) != 0 || f.IsJS()) {
			return false
		}
	}
	return true
}

func plainExpression(node *ast.Node) bool {
	node = ast.SkipParentheses(node)
	switch node.Kind {
	case ast.KindPostfixUnaryExpression, ast.KindPrefixUnaryExpression, ast.KindTemplateExpression, ast.KindRegularExpressionLiteral, ast.KindArrowFunction, ast.KindFunctionExpression,
		ast.KindVoidExpression, ast.KindTypeOfExpression, ast.KindDeleteExpression, ast.KindNullKeyword, ast.KindTrueKeyword, ast.KindFalseKeyword, ast.KindNumericLiteral, ast.KindBigIntLiteral, ast.KindStringLiteral, ast.KindNoSubstitutionTemplateLiteral:
		return true
	case ast.KindBinaryExpression:
		return ast.IsBitwiseOperatorOrHigher(node.AsBinaryExpression().OperatorToken.Kind)
	case ast.KindObjectLiteralExpression:
		for _, prop := range node.AsObjectLiteralExpression().Properties.Nodes {
			if ast.IsSpreadAssignment(prop) {
				return false
			}
			name := prop.Name()
			if name == nil || ast.IsComputedPropertyName(name) || name.Text() == "then" {
				return false
			}
		}
		return true
	case ast.KindArrayLiteralExpression:
		for _, elem := range node.AsArrayLiteralExpression().Elements.Nodes {
			if !plainExpression(elem) {
				return false
			}
		}
		return true
	}
	return false
}

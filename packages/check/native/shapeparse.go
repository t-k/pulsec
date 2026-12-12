package main

import "strings"

// A deliberately closed grammar. Unsupported syntax discards the entire tree.
type shapeNode struct {
	tag, text string
	kids      []*shapeNode
	exported  bool
	raw       string
}

type shapeParser struct {
	rest, tok string
	newline   bool
	comments  bool
	depth     int
}

type shapeUnsupported struct{}

func parseShapes(text string) (nodes []*shapeNode, ok bool) {
	if len(text) == 0 || len(text) > 1<<16 {
		return nil, false
	}
	defer func() {
		if r := recover(); r != nil {
			if _, invalid := r.(shapeUnsupported); !invalid {
				panic(r)
			}
			nodes, ok = nil, false
		}
	}()
	p := shapeParser{rest: text}
	p.next()
	if p.tok != "export" && p.tok != "type" {
		return nil, false
	}
	module := false
	for p.tok != "" {
		exported := p.tok == "export"
		module = module || exported
		n := p.declaration()
		n.exported = exported
		nodes = append(nodes, n)
	}
	if !module {
		return nil, false
	}
	return nodes, true
}

func shapeLetter(b byte) bool {
	return b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b == '_' || b == '$'
}
func shapeDigit(b byte) bool { return b >= '0' && b <= '9' }

func (p *shapeParser) next() {
	s := p.rest
	p.newline = false
	for len(s) > 0 {
		if p.comments && strings.HasPrefix(s, "//") {
			end := strings.IndexAny(s, "\r\n")
			if end < 0 {
				s = ""
				break
			}
			s = s[end:]
			continue
		}
		if p.comments && strings.HasPrefix(s, "/*") {
			end := strings.Index(s[2:], "*/")
			if end < 0 {
				panic(shapeUnsupported{})
			}
			p.newline = p.newline || strings.ContainsAny(s[:end+4], "\r\n")
			s = s[end+4:]
			continue
		}
		if s[0] == '\n' || s[0] == '\r' {
			p.newline = true
		} else if s[0] != ' ' && s[0] != '\t' {
			break
		}
		s = s[1:]
	}
	if s == "" {
		p.tok, p.rest = "", ""
		return
	}
	n := 1
	switch b := s[0]; {
	case shapeLetter(b):
		for n < len(s) && (shapeLetter(s[n]) || shapeDigit(s[n])) {
			n++
		}
	case shapeDigit(b):
		for n < len(s) && shapeDigit(s[n]) {
			n++
		}
		if n > 1 && b == '0' {
			panic(shapeUnsupported{})
		}
	case b == '\'' || b == '"':
		for n < len(s) && s[n] != b {
			if s[n] < ' ' || s[n] > '~' || s[n] == '\\' {
				panic(shapeUnsupported{})
			}
			n++
		}
		if n == len(s) {
			panic(shapeUnsupported{})
		}
		n++
	case strings.HasPrefix(s, "==="):
		n = 3
	}
	p.tok, p.rest = s[:n], s[n:]
}

func (p *shapeParser) take(s string) bool {
	if p.tok != s {
		return false
	}
	p.next()
	return true
}
func (p *shapeParser) need(s string) {
	if !p.take(s) {
		panic(shapeUnsupported{})
	}
}

func shapePrimitive(s string) bool { return s == "string" || s == "number" || s == "boolean" }

func (p *shapeParser) ident() string {
	s := p.tok
	if s == "" || !shapeLetter(s[0]) {
		panic(shapeUnsupported{})
	}
	switch s {
	case "arguments", "eval", "await", "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete", "do", "else", "enum", "export", "extends", "false", "finally", "for", "function", "if", "implements", "import", "in", "instanceof", "interface", "let", "new", "null", "package", "private", "protected", "public", "return", "static", "super", "switch", "this", "throw", "true", "try", "typeof", "var", "void", "while", "with", "yield",
		"any", "bigint", "boolean", "never", "number", "object", "string", "symbol", "undefined", "unknown", "infer", "keyof", "readonly", "unique", "intrinsic", "__proto__":
		panic(shapeUnsupported{})
	}
	p.next()
	return s
}

func shapeTree(tag, text string, kids ...*shapeNode) *shapeNode {
	return &shapeNode{tag: tag, text: text, kids: kids}
}

func (p *shapeParser) param() *shapeNode {
	if !p.take("<") {
		return nil
	}
	var params []*shapeNode
	for {
		param := shapeTree("param", p.ident())
		if p.take("extends") {
			param.kids = append(param.kids, p.typ(1))
		}
		params = append(params, param)
		if !p.take(",") {
			break
		}
	}
	p.need(">")
	if len(params) == 1 {
		return params[0]
	}
	return shapeTree("params", "", params...)
}
func (p *shapeParser) annotation() *shapeNode {
	if p.take(":") {
		return p.typ(0)
	}
	return nil
}

func (p *shapeParser) declaration() *shapeNode {
	exported := p.take("export")
	switch {
	case p.take("type"):
		if p.newline {
			panic(shapeUnsupported{})
		}
		name := p.ident()
		param := p.param()
		p.need("=")
		typ := p.typ(0)
		p.need(";")
		if param != nil {
			return shapeTree("alias", name, param, typ)
		}
		return shapeTree("alias", name, typ)
	case exported && p.take("const"):
		name := p.ident()
		typ := p.annotation()
		p.need("=")
		if typ == nil && (p.tok == "(" || p.tok == "<") {
			n := p.function(name, true)
			n.tag = "arrow"
			return n
		}
		expr := p.expr()
		p.need(";")
		return shapeTree("const", name, typ, expr)
	case exported && p.take("function"):
		return p.function(p.ident(), false)
	default:
		panic(shapeUnsupported{})
	}
}

func (p *shapeParser) function(name string, arrow bool) *shapeNode {
	param := p.param()
	p.need("(")
	var args []*shapeNode
	for {
		id := p.ident()
		p.need(":")
		args = append(args, shapeTree("arg", id, p.typ(0)))
		if !p.take(",") {
			break
		}
	}
	p.need(")")
	arg := args[0]
	if len(args) > 1 {
		arg = shapeTree("args", "", args...)
	}
	result := p.annotation()
	if !arrow && result != nil && p.take(";") {
		return shapeTree("overload", name, param, arg, result)
	}
	if arrow {
		if p.newline || p.tok != "=" || !strings.HasPrefix(p.rest, ">") {
			panic(shapeUnsupported{})
		}
		p.next()
		p.need(">")
		if p.tok == "{" {
			panic(shapeUnsupported{})
		}
	} else {
		p.need("{")
		p.need("return")
		if p.newline {
			panic(shapeUnsupported{})
		}
	}
	body := p.expr()
	p.need(";")
	if !arrow {
		p.need("}")
		p.take(";")
	}
	return shapeTree("func", name, param, arg, result, body)
}

// Charge postfix and binary chains as well as recursive calls.
func (p *shapeParser) enter() {
	p.depth++
	if p.depth > 64 {
		panic(shapeUnsupported{})
	}
}

func (p *shapeParser) fields(typed bool) *shapeNode {
	tag := "object"
	if typed {
		tag = "objectType"
	}
	n := shapeTree(tag, "")
	seen := make(map[string]bool)
	for !p.take("}") {
		key := p.ident()
		if seen[key] {
			panic(shapeUnsupported{})
		}
		seen[key] = true
		p.need(":")
		var val *shapeNode
		if typed {
			val = p.typ(0)
		} else {
			val = p.expr()
		}
		n.kids = append(n.kids, shapeTree("field", key, val))
		if !p.take(",") && !(typed && p.take(";")) {
			p.need("}")
			break
		}
	}
	return n
}

// Conditional types bind more weakly than unions and intersections.
func (p *shapeParser) typ(min int) *shapeNode {
	depth := p.depth
	p.enter()
	var n *shapeNode
	switch {
	case p.take("{"):
		readonly := p.take("readonly")
		if readonly && p.newline {
			panic(shapeUnsupported{})
		}
		if p.take("[") {
			key := p.ident()
			p.need("in")
			source := p.typ(0)
			p.need("]")
			p.need(":")
			n = shapeTree("mapped", key, source, p.typ(0))
			p.take(";")
			p.need("}")
		} else {
			if readonly {
				panic(shapeUnsupported{})
			}
			n = p.fields(true)
		}
	case p.take("typeof"):
		n = shapeTree("query", p.ident())
	case p.take("keyof"):
		n = shapeTree("keyof", "", p.typ(3))
	case p.take("["):
		n = shapeTree("tuple", "")
		for !p.take("]") {
			n.kids = append(n.kids, p.typ(0))
			if !p.take(",") {
				p.need("]")
				break
			}
		}
	case len(p.tok) >= 2 && (p.tok[0] == '\'' || p.tok[0] == '"'):
		n = shapeTree("key", p.tok[1:len(p.tok)-1])
		p.next()
	case p.tok != "" && shapeDigit(p.tok[0]):
		n = shapeTree("position", p.tok)
		p.next()
	case p.take("("):
		if p.take("infer") {
			n = shapeTree("infer", p.ident())
		} else {
			n = p.typ(0)
		}
		p.need(")")
	case shapePrimitive(p.tok) || p.tok == "never":
		n = shapeTree("name", p.tok)
		p.next()
	default:
		name := p.ident()
		if !p.newline && p.take("<") {
			n = shapeTree("apply", name, p.typ(0))
			for p.take(",") {
				n.kids = append(n.kids, p.typ(0))
			}
			p.need(">")
		} else {
			n = shapeTree("name", name)
		}
	}
	for !p.newline && p.take("[") {
		p.enter()
		if p.take("]") {
			n = shapeTree("arrayType", "", n)
		} else {
			n = shapeTree("lookup", "", n, p.typ(0))
			p.need("]")
		}
	}
	for {
		switch {
		case min <= 2 && p.take("&"):
			p.enter()
			n = shapeTree("intersection", "", n, p.typ(3))
		case min <= 1 && p.take("|"):
			p.enter()
			n = shapeTree("union", "", n, p.typ(2))
		default:
			if min == 0 && !p.newline && p.take("extends") {
				test := p.typ(1)
				p.need("?")
				yes := p.typ(0)
				p.need(":")
				n = shapeTree("conditional", "", n, test, yes, p.typ(0))
			}
			p.depth = depth
			return n
		}
	}
}

func (p *shapeParser) expr() *shapeNode {
	depth := p.depth
	p.enter()
	var n *shapeNode
	s := p.tok
	switch {
	case s == "":
		panic(shapeUnsupported{})
	case p.take("("):
		n = p.expr()
		p.need(")")
	case p.take("typeof"):
		name := p.ident()
		p.need("===")
		guard := p.tok
		if len(guard) < 2 || (guard[0] != '"' && guard[0] != '\'') || !shapePrimitive(guard[1:len(guard)-1]) {
			panic(shapeUnsupported{})
		}
		p.next()
		p.need("?")
		yes := p.expr()
		p.need(":")
		n = shapeTree("guard", name, shapeTree("name", guard[1:len(guard)-1]), yes, p.expr())
		p.depth = depth
		return n
	case p.take("{"):
		n = p.fields(false)
	case p.take("["):
		n = shapeTree("array", "")
		for !p.take("]") {
			n.kids = append(n.kids, p.expr())
			if !p.take(",") {
				p.need("]")
				break
			}
		}
	case shapeDigit(s[0]):
		n = shapeTree("literal", "number")
		p.next()
		if p.tok == "." {
			panic(shapeUnsupported{})
		}
	case s[0] == '"' || s[0] == '\'':
		n = shapeTree("literal", "string")
		n.raw = s[1 : len(s)-1]
		p.next()
	case p.take("true") || p.take("false"):
		n = shapeTree("literal", "boolean")
	default:
		name := p.ident()
		var types *shapeNode
		if !p.newline && p.take("<") {
			types = shapeTree("typeArgs", "", p.typ(0))
			for p.take(",") {
				types.kids = append(types.kids, p.typ(0))
			}
			p.need(">")
			if p.tok != "(" {
				panic(shapeUnsupported{})
			}
		}
		if p.take("(") {
			n = shapeTree("call", name, p.expr())
			if types != nil {
				n.kids = append([]*shapeNode{types}, n.kids...)
			}
			for p.take(",") {
				n.kids = append(n.kids, p.expr())
			}
			p.need(")")
		} else {
			n = shapeTree("ref", name)
		}
	}
	for {
		switch {
		case p.take("."):
			p.enter()
			n = shapeTree("get", p.ident(), n)
		case p.take("["):
			p.enter()
			if p.tok == "" || !shapeDigit(p.tok[0]) {
				if p.tok != "" && (p.tok[0] == '\'' || p.tok[0] == '"') {
					n = shapeTree("get", p.tok[1:len(p.tok)-1], n)
					p.next()
				} else {
					n = shapeTree("access", p.ident(), n)
				}
				p.need("]")
				continue
			}
			pos := p.tok
			p.next()
			p.need("]")
			n = shapeTree("index", "", n)
			n.raw = pos
		default:
			p.depth = depth
			return n
		}
	}
}

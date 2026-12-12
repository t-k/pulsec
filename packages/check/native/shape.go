package main

// Primitive bit positions match verification/lean/Shape.lean. A nil type
// declines a derivation, including an empty intersection or unreachable arm.
type shapeType struct {
	mask   uint8
	fields map[string]*shapeType
	elem   *shapeType
}

var shapeMasks = [8]*shapeType{nil, {mask: 1}, {mask: 2}, {mask: 3}, {mask: 4}, {mask: 5}, {mask: 6}, {mask: 7}}

func primitiveType(name string) *shapeType {
	switch name {
	case "number":
		return shapeMasks[1]
	case "string":
		return shapeMasks[2]
	case "boolean":
		return shapeMasks[4]
	}
	return nil
}

type shapeSignature struct {
	input, output *shapeType
	identity      bool
}

type shapeScope struct {
	values            map[string]*shapeType
	funcs             map[string]shapeSignature
	aliases           map[string]*shapeType
	generic           map[string][8]*shapeType
	local, parameter  string
	binding, argument *shapeType
	budget            int
}

// Bound work on repeated structural comparisons of shared subtrees.
func (s *shapeScope) fits(x, y *shapeType) bool {
	s.budget--
	if s.budget < 0 || x == nil || y == nil {
		return false
	}
	if x == y {
		return true
	}
	if x.mask != 0 {
		return x.mask&y.mask == x.mask
	}
	if x.elem != nil {
		return s.fits(x.elem, y.elem)
	}
	if y.fields == nil || len(x.fields) != len(y.fields) {
		return false
	}
	for name, t := range x.fields {
		if !s.fits(t, y.fields[name]) {
			return false
		}
	}
	return true
}

func (s *shapeScope) resolve(n *shapeNode) *shapeType {
	s.budget--
	if s.budget < 0 {
		return nil
	}
	k := n.kids
	switch n.tag {
	case "name":
		if t := primitiveType(n.text); t != nil {
			return t
		}
		if n.text == s.parameter {
			return s.argument
		}
		return s.aliases[n.text]
	case "apply":
		if n.text == s.parameter {
			return nil
		}
		if a := s.resolve(k[0]); a != nil && a.mask != 0 {
			return s.generic[n.text][a.mask]
		}
	case "arrayType":
		if e := s.resolve(k[0]); e != nil {
			return &shapeType{elem: e}
		}
	case "objectType", "object":
		if len(k) == 0 {
			return nil
		}
		fields := make(map[string]*shapeType, len(k))
		for _, f := range k {
			t := s.resolve(f.kids[0])
			if t == nil {
				return nil
			}
			fields[f.text] = t
		}
		return &shapeType{fields: fields}
	case "union", "intersection":
		a, b := s.resolve(k[0]), s.resolve(k[1])
		if a == nil || b == nil {
			return nil
		}
		if a.mask != 0 && b.mask != 0 {
			if n.tag == "union" {
				return shapeMasks[a.mask|b.mask]
			}
			return shapeMasks[a.mask&b.mask]
		}
		if n.tag == "intersection" && a.fields != nil && b.fields != nil {
			s.budget -= len(a.fields) + len(b.fields)
			if s.budget < 0 {
				return nil
			}
			fields := make(map[string]*shapeType, len(a.fields)+len(b.fields))
			for key, t := range a.fields {
				fields[key] = t
			}
			for key, t := range b.fields {
				if fields[key] != nil {
					return nil
				}
				fields[key] = t
			}
			return &shapeType{fields: fields}
		}
	case "conditional":
		// Only naked type parameters and fixed primitive branches distribute here.
		if s.argument == nil || k[0].tag != "name" || k[0].text != s.parameter {
			return nil
		}
		for _, part := range k[1:] {
			if part.tag != "name" || primitiveType(part.text) == nil {
				return nil
			}
		}
		x, test := s.argument.mask, primitiveType(k[1].text).mask
		var result uint8
		if x&test != 0 {
			result |= primitiveType(k[2].text).mask
		}
		if x&^test != 0 {
			result |= primitiveType(k[3].text).mask
		}
		return shapeMasks[result]
	case "literal":
		return primitiveType(n.text)
	case "ref":
		if n.text == s.local {
			return s.binding
		}
		return s.values[n.text]
	case "array":
		if len(k) == 0 {
			return nil
		}
		first := s.resolve(k[0])
		if first == nil || first.mask == 0 {
			return nil
		}
		for _, v := range k[1:] {
			if s.resolve(v) != first {
				return nil
			}
		}
		return &shapeType{elem: first}
	case "get":
		if base := s.resolve(k[0]); base != nil {
			return base.fields[n.text]
		}
	case "index":
		if base := s.resolve(k[0]); base != nil {
			return base.elem
		}
	case "guard":
		if n.text != s.local || s.binding == nil || s.binding.mask == 0 {
			return nil
		}
		old := s.binding
		test := primitiveType(k[0].text).mask
		yes, no := shapeMasks[old.mask&test], shapeMasks[old.mask&^test]
		if yes == nil || no == nil {
			return nil
		}
		s.binding = yes
		a := s.resolve(k[1])
		s.binding = no
		b := s.resolve(k[2])
		s.binding = old
		if a != nil && b != nil && a.mask != 0 && b.mask != 0 {
			return shapeMasks[a.mask|b.mask]
		}
	case "call":
		if n.text == s.local {
			return nil
		}
		fn, ok := s.funcs[n.text]
		if !ok {
			return nil
		}
		arg := s.resolve(k[0])
		if fn.identity {
			return arg
		}
		if s.fits(arg, fn.input) {
			return fn.output
		}
	}
	return nil
}

func (s *shapeScope) function(n *shapeNode) bool {
	param, arg, result, body := n.kids[0], n.kids[1], n.kids[2], n.kids[3]
	if param != nil {
		// Prove the body is the polymorphic identity before instantiating it.
		if arg.kids[0].tag != "name" || arg.kids[0].text != param.text || body.tag != "ref" || body.text != arg.text ||
			result != nil && (result.tag != "name" || result.text != param.text) {
			return false
		}
		s.funcs[n.text] = shapeSignature{identity: true}
		return true
	}
	input := s.resolve(arg.kids[0])
	if input == nil {
		return false
	}
	s.local, s.binding = arg.text, input
	output := s.resolve(body)
	s.local, s.binding = "", nil
	if output == nil {
		return false
	}
	if result != nil {
		declared := s.resolve(result)
		if !s.fits(output, declared) {
			return false
		}
		output = declared
	}
	s.funcs[n.text] = shapeSignature{input: input, output: output}
	return true
}

func checkShapes(text string) bool {
	nodes, ok := parseShapes(text)
	if !ok {
		return false
	}
	s := shapeScope{values: map[string]*shapeType{}, funcs: map[string]shapeSignature{}, aliases: map[string]*shapeType{}, generic: map[string][8]*shapeType{}, budget: 32768}
	seen := make(map[string]bool)
	closed := false
	for _, n := range nodes {
		if seen[n.text] {
			return false
		}
		seen[n.text] = true
		k := n.kids
		switch n.tag {
		case "alias":
			if len(k) == 1 {
				t := s.resolve(k[0])
				if t == nil {
					return false
				}
				s.aliases[n.text] = t
			} else {
				// Validate every substitution before making a generic alias available.
				var table [8]*shapeType
				s.parameter = k[0].text
				for i := 1; i < len(table); i++ {
					s.argument = shapeMasks[i]
					table[i] = s.resolve(k[1])
					if table[i] == nil {
						return false
					}
				}
				s.parameter, s.argument = "", nil
				s.generic[n.text] = table
			}
		case "func":
			if !s.function(n) {
				return false
			}
			closed = true
		case "const":
			actual := s.resolve(k[1])
			if actual == nil {
				return false
			}
			if k[0] != nil {
				target := s.resolve(k[0])
				if !s.fits(actual, target) {
					return false
				}
				actual = target
			}
			s.values[n.text] = actual
			closed = true
		default:
			return false
		}
	}
	return closed
}

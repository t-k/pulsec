package main

import (
	"strings"
	"testing"
)

func originalModuleText(text string) bool {
	return len(text) <= 1<<16 && !strings.ContainsAny(text, "\\\u2028\u2029") && !strings.Contains(text, "///") && !strings.Contains(text, "@ts-") && !strings.Contains(text, "@jsx")
}

func TestModuleText(t *testing.T) {
	for _, content := range []string{"", "\\", "\u2028", "\u2029", "///", "@ts-", "@jsx", "//", "@ts", "@js", "\xe2\x80", "\u2027", "\u202a", "型"} {
		for _, size := range []int{0, 31, 1024, 1<<16 - 1, 1 << 16, 1<<16 + 1} {
			text := strings.Repeat("a", size) + content
			if safeModuleText(text) != originalModuleText(text) {
				t.Fatalf("%q after %d bytes", content, size)
			}
		}
	}
}

func BenchmarkModuleText(b *testing.B) {
	text := strings.Repeat("export type T = '日本語' | number\n", 256)
	for _, tc := range []struct {
		name  string
		check func(string) bool
	}{{"original", originalModuleText}, {"current", safeModuleText}} {
		b.Run(tc.name, func(b *testing.B) {
			b.SetBytes(int64(len(text)))
			for b.Loop() {
				if !tc.check(text) {
					b.Fatal("rejected module")
				}
			}
		})
	}
}

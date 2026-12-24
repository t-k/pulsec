#ifndef TMT_JSX_SVG_TAGS_H
#define TMT_JSX_SVG_TAGS_H

/*
 * The tag names that mean an SVG element without an <svg> around them: the SVGElements set of dom-expressions, as in
 * babel-plugin-jsx-dom-expressions 0.40.14 (babel-preset-solid 1.9.19). The names that HTML shares, a, script, style
 * and title, are absent there as well. test/compiler-solid.test.mts holds this list to the recorded set.
 *
 * A name is compared as big-endian groups of four bytes, padded with zeros. That takes its width and one to five
 * integer comparisons, and keeps array reads out of the long list of alternatives, which the prover cannot take.
 */

#include <stdbool.h>
#include <stdint.h>

#include "pal.h"

#define JSX_QUAD(p, q, r, s) \
  ((uint32_t)(p) * 16777216U + (uint32_t)(q) * 65536U + (uint32_t)(r) * 256U + (uint32_t)(s))

#define JSX_SVG_1(a) ( \
  /* g */ ((a) == JSX_QUAD('g', 0, 0, 0)))
#define JSX_SVG_3(a) ( \
  /* set */ ((a) == JSX_QUAD('s', 'e', 't', 0)) || \
  /* svg */ ((a) == JSX_QUAD('s', 'v', 'g', 0)) || \
  /* use */ ((a) == JSX_QUAD('u', 's', 'e', 0)))
#define JSX_SVG_4(a) ( \
  /* defs */ ((a) == JSX_QUAD('d', 'e', 'f', 's')) || \
  /* desc */ ((a) == JSX_QUAD('d', 'e', 's', 'c')) || \
  /* font */ ((a) == JSX_QUAD('f', 'o', 'n', 't')) || \
  /* line */ ((a) == JSX_QUAD('l', 'i', 'n', 'e')) || \
  /* mask */ ((a) == JSX_QUAD('m', 'a', 's', 'k')) || \
  /* path */ ((a) == JSX_QUAD('p', 'a', 't', 'h')) || \
  /* rect */ ((a) == JSX_QUAD('r', 'e', 'c', 't')) || \
  /* stop */ ((a) == JSX_QUAD('s', 't', 'o', 'p')) || \
  /* text */ ((a) == JSX_QUAD('t', 'e', 'x', 't')) || \
  /* tref */ ((a) == JSX_QUAD('t', 'r', 'e', 'f')) || \
  /* view */ ((a) == JSX_QUAD('v', 'i', 'e', 'w')))
#define JSX_SVG_5(a, b) ( \
  /* glyph */ ((a) == JSX_QUAD('g', 'l', 'y', 'p') && (b) == JSX_QUAD('h', 0, 0, 0)) || \
  /* hkern */ ((a) == JSX_QUAD('h', 'k', 'e', 'r') && (b) == JSX_QUAD('n', 0, 0, 0)) || \
  /* image */ ((a) == JSX_QUAD('i', 'm', 'a', 'g') && (b) == JSX_QUAD('e', 0, 0, 0)) || \
  /* mpath */ ((a) == JSX_QUAD('m', 'p', 'a', 't') && (b) == JSX_QUAD('h', 0, 0, 0)) || \
  /* tspan */ ((a) == JSX_QUAD('t', 's', 'p', 'a') && (b) == JSX_QUAD('n', 0, 0, 0)) || \
  /* vkern */ ((a) == JSX_QUAD('v', 'k', 'e', 'r') && (b) == JSX_QUAD('n', 0, 0, 0)))
#define JSX_SVG_6(a, b) ( \
  /* circle */ ((a) == JSX_QUAD('c', 'i', 'r', 'c') && (b) == JSX_QUAD('l', 'e', 0, 0)) || \
  /* cursor */ ((a) == JSX_QUAD('c', 'u', 'r', 's') && (b) == JSX_QUAD('o', 'r', 0, 0)) || \
  /* feTile */ ((a) == JSX_QUAD('f', 'e', 'T', 'i') && (b) == JSX_QUAD('l', 'e', 0, 0)) || \
  /* filter */ ((a) == JSX_QUAD('f', 'i', 'l', 't') && (b) == JSX_QUAD('e', 'r', 0, 0)) || \
  /* marker */ ((a) == JSX_QUAD('m', 'a', 'r', 'k') && (b) == JSX_QUAD('e', 'r', 0, 0)) || \
  /* switch */ ((a) == JSX_QUAD('s', 'w', 'i', 't') && (b) == JSX_QUAD('c', 'h', 0, 0)) || \
  /* symbol */ ((a) == JSX_QUAD('s', 'y', 'm', 'b') && (b) == JSX_QUAD('o', 'l', 0, 0)))
#define JSX_SVG_7(a, b) ( \
  /* animate */ ((a) == JSX_QUAD('a', 'n', 'i', 'm') && (b) == JSX_QUAD('a', 't', 'e', 0)) || \
  /* ellipse */ ((a) == JSX_QUAD('e', 'l', 'l', 'i') && (b) == JSX_QUAD('p', 's', 'e', 0)) || \
  /* feBlend */ ((a) == JSX_QUAD('f', 'e', 'B', 'l') && (b) == JSX_QUAD('e', 'n', 'd', 0)) || \
  /* feFlood */ ((a) == JSX_QUAD('f', 'e', 'F', 'l') && (b) == JSX_QUAD('o', 'o', 'd', 0)) || \
  /* feFuncA */ ((a) == JSX_QUAD('f', 'e', 'F', 'u') && (b) == JSX_QUAD('n', 'c', 'A', 0)) || \
  /* feFuncB */ ((a) == JSX_QUAD('f', 'e', 'F', 'u') && (b) == JSX_QUAD('n', 'c', 'B', 0)) || \
  /* feFuncG */ ((a) == JSX_QUAD('f', 'e', 'F', 'u') && (b) == JSX_QUAD('n', 'c', 'G', 0)) || \
  /* feFuncR */ ((a) == JSX_QUAD('f', 'e', 'F', 'u') && (b) == JSX_QUAD('n', 'c', 'R', 0)) || \
  /* feImage */ ((a) == JSX_QUAD('f', 'e', 'I', 'm') && (b) == JSX_QUAD('a', 'g', 'e', 0)) || \
  /* feMerge */ ((a) == JSX_QUAD('f', 'e', 'M', 'e') && (b) == JSX_QUAD('r', 'g', 'e', 0)) || \
  /* pattern */ ((a) == JSX_QUAD('p', 'a', 't', 't') && (b) == JSX_QUAD('e', 'r', 'n', 0)) || \
  /* polygon */ ((a) == JSX_QUAD('p', 'o', 'l', 'y') && (b) == JSX_QUAD('g', 'o', 'n', 0)))
#define JSX_SVG_8(a, b) ( \
  /* altGlyph */ ((a) == JSX_QUAD('a', 'l', 't', 'G') && (b) == JSX_QUAD('l', 'y', 'p', 'h')) || \
  /* clipPath */ ((a) == JSX_QUAD('c', 'l', 'i', 'p') && (b) == JSX_QUAD('P', 'a', 't', 'h')) || \
  /* feOffset */ ((a) == JSX_QUAD('f', 'e', 'O', 'f') && (b) == JSX_QUAD('f', 's', 'e', 't')) || \
  /* glyphRef */ ((a) == JSX_QUAD('g', 'l', 'y', 'p') && (b) == JSX_QUAD('h', 'R', 'e', 'f')) || \
  /* metadata */ ((a) == JSX_QUAD('m', 'e', 't', 'a') && (b) == JSX_QUAD('d', 'a', 't', 'a')) || \
  /* polyline */ ((a) == JSX_QUAD('p', 'o', 'l', 'y') && (b) == JSX_QUAD('l', 'i', 'n', 'e')) || \
  /* textPath */ ((a) == JSX_QUAD('t', 'e', 'x', 't') && (b) == JSX_QUAD('P', 'a', 't', 'h')))
#define JSX_SVG_9(a, b, c) ( \
  /* font-face */ ((a) == JSX_QUAD('f', 'o', 'n', 't') && (b) == JSX_QUAD('-', 'f', 'a', 'c') && (c) == JSX_QUAD('e', 0, 0, 0)))
#define JSX_SVG_11(a, b, c) ( \
  /* altGlyphDef */ ((a) == JSX_QUAD('a', 'l', 't', 'G') && (b) == JSX_QUAD('l', 'y', 'p', 'h') && (c) == JSX_QUAD('D', 'e', 'f', 0)) || \
  /* feComposite */ ((a) == JSX_QUAD('f', 'e', 'C', 'o') && (b) == JSX_QUAD('m', 'p', 'o', 's') && (c) == JSX_QUAD('i', 't', 'e', 0)) || \
  /* feMergeNode */ ((a) == JSX_QUAD('f', 'e', 'M', 'e') && (b) == JSX_QUAD('r', 'g', 'e', 'N') && (c) == JSX_QUAD('o', 'd', 'e', 0)) || \
  /* feSpotLight */ ((a) == JSX_QUAD('f', 'e', 'S', 'p') && (b) == JSX_QUAD('o', 't', 'L', 'i') && (c) == JSX_QUAD('g', 'h', 't', 0)))
#define JSX_SVG_12(a, b, c) ( \
  /* altGlyphItem */ ((a) == JSX_QUAD('a', 'l', 't', 'G') && (b) == JSX_QUAD('l', 'y', 'p', 'h') && (c) == JSX_QUAD('I', 't', 'e', 'm')) || \
  /* animateColor */ ((a) == JSX_QUAD('a', 'n', 'i', 'm') && (b) == JSX_QUAD('a', 't', 'e', 'C') && (c) == JSX_QUAD('o', 'l', 'o', 'r')) || \
  /* feDropShadow */ ((a) == JSX_QUAD('f', 'e', 'D', 'r') && (b) == JSX_QUAD('o', 'p', 'S', 'h') && (c) == JSX_QUAD('a', 'd', 'o', 'w')) || \
  /* feMorphology */ ((a) == JSX_QUAD('f', 'e', 'M', 'o') && (b) == JSX_QUAD('r', 'p', 'h', 'o') && (c) == JSX_QUAD('l', 'o', 'g', 'y')) || \
  /* fePointLight */ ((a) == JSX_QUAD('f', 'e', 'P', 'o') && (b) == JSX_QUAD('i', 'n', 't', 'L') && (c) == JSX_QUAD('i', 'g', 'h', 't')) || \
  /* feTurbulence */ ((a) == JSX_QUAD('f', 'e', 'T', 'u') && (b) == JSX_QUAD('r', 'b', 'u', 'l') && (c) == JSX_QUAD('e', 'n', 'c', 'e')))
#define JSX_SVG_13(a, b, c, d) ( \
  /* animateMotion */ ((a) == JSX_QUAD('a', 'n', 'i', 'm') && (b) == JSX_QUAD('a', 't', 'e', 'M') && (c) == JSX_QUAD('o', 't', 'i', 'o') && (d) == JSX_QUAD('n', 0, 0, 0)) || \
  /* color-profile */ ((a) == JSX_QUAD('c', 'o', 'l', 'o') && (b) == JSX_QUAD('r', '-', 'p', 'r') && (c) == JSX_QUAD('o', 'f', 'i', 'l') && (d) == JSX_QUAD('e', 0, 0, 0)) || \
  /* feColorMatrix */ ((a) == JSX_QUAD('f', 'e', 'C', 'o') && (b) == JSX_QUAD('l', 'o', 'r', 'M') && (c) == JSX_QUAD('a', 't', 'r', 'i') && (d) == JSX_QUAD('x', 0, 0, 0)) || \
  /* font-face-src */ ((a) == JSX_QUAD('f', 'o', 'n', 't') && (b) == JSX_QUAD('-', 'f', 'a', 'c') && (c) == JSX_QUAD('e', '-', 's', 'r') && (d) == JSX_QUAD('c', 0, 0, 0)) || \
  /* font-face-uri */ ((a) == JSX_QUAD('f', 'o', 'n', 't') && (b) == JSX_QUAD('-', 'f', 'a', 'c') && (c) == JSX_QUAD('e', '-', 'u', 'r') && (d) == JSX_QUAD('i', 0, 0, 0)) || \
  /* foreignObject */ ((a) == JSX_QUAD('f', 'o', 'r', 'e') && (b) == JSX_QUAD('i', 'g', 'n', 'O') && (c) == JSX_QUAD('b', 'j', 'e', 'c') && (d) == JSX_QUAD('t', 0, 0, 0)) || \
  /* missing-glyph */ ((a) == JSX_QUAD('m', 'i', 's', 's') && (b) == JSX_QUAD('i', 'n', 'g', '-') && (c) == JSX_QUAD('g', 'l', 'y', 'p') && (d) == JSX_QUAD('h', 0, 0, 0)))
#define JSX_SVG_14(a, b, c, d) ( \
  /* feDistantLight */ ((a) == JSX_QUAD('f', 'e', 'D', 'i') && (b) == JSX_QUAD('s', 't', 'a', 'n') && (c) == JSX_QUAD('t', 'L', 'i', 'g') && (d) == JSX_QUAD('h', 't', 0, 0)) || \
  /* feGaussianBlur */ ((a) == JSX_QUAD('f', 'e', 'G', 'a') && (b) == JSX_QUAD('u', 's', 's', 'i') && (c) == JSX_QUAD('a', 'n', 'B', 'l') && (d) == JSX_QUAD('u', 'r', 0, 0)) || \
  /* font-face-name */ ((a) == JSX_QUAD('f', 'o', 'n', 't') && (b) == JSX_QUAD('-', 'f', 'a', 'c') && (c) == JSX_QUAD('e', '-', 'n', 'a') && (d) == JSX_QUAD('m', 'e', 0, 0)) || \
  /* linearGradient */ ((a) == JSX_QUAD('l', 'i', 'n', 'e') && (b) == JSX_QUAD('a', 'r', 'G', 'r') && (c) == JSX_QUAD('a', 'd', 'i', 'e') && (d) == JSX_QUAD('n', 't', 0, 0)) || \
  /* radialGradient */ ((a) == JSX_QUAD('r', 'a', 'd', 'i') && (b) == JSX_QUAD('a', 'l', 'G', 'r') && (c) == JSX_QUAD('a', 'd', 'i', 'e') && (d) == JSX_QUAD('n', 't', 0, 0)))
#define JSX_SVG_16(a, b, c, d) ( \
  /* animateTransform */ ((a) == JSX_QUAD('a', 'n', 'i', 'm') && (b) == JSX_QUAD('a', 't', 'e', 'T') && (c) == JSX_QUAD('r', 'a', 'n', 's') && (d) == JSX_QUAD('f', 'o', 'r', 'm')) || \
  /* feConvolveMatrix */ ((a) == JSX_QUAD('f', 'e', 'C', 'o') && (b) == JSX_QUAD('n', 'v', 'o', 'l') && (c) == JSX_QUAD('v', 'e', 'M', 'a') && (d) == JSX_QUAD('t', 'r', 'i', 'x')) || \
  /* font-face-format */ ((a) == JSX_QUAD('f', 'o', 'n', 't') && (b) == JSX_QUAD('-', 'f', 'a', 'c') && (c) == JSX_QUAD('e', '-', 'f', 'o') && (d) == JSX_QUAD('r', 'm', 'a', 't')))
#define JSX_SVG_17(a, b, c, d, e) ( \
  /* feDiffuseLighting */ ((a) == JSX_QUAD('f', 'e', 'D', 'i') && (b) == JSX_QUAD('f', 'f', 'u', 's') && (c) == JSX_QUAD('e', 'L', 'i', 'g') && (d) == JSX_QUAD('h', 't', 'i', 'n') && (e) == JSX_QUAD('g', 0, 0, 0)) || \
  /* feDisplacementMap */ ((a) == JSX_QUAD('f', 'e', 'D', 'i') && (b) == JSX_QUAD('s', 'p', 'l', 'a') && (c) == JSX_QUAD('c', 'e', 'm', 'e') && (d) == JSX_QUAD('n', 't', 'M', 'a') && (e) == JSX_QUAD('p', 0, 0, 0)))
#define JSX_SVG_18(a, b, c, d, e) ( \
  /* feSpecularLighting */ ((a) == JSX_QUAD('f', 'e', 'S', 'p') && (b) == JSX_QUAD('e', 'c', 'u', 'l') && (c) == JSX_QUAD('a', 'r', 'L', 'i') && (d) == JSX_QUAD('g', 'h', 't', 'i') && (e) == JSX_QUAD('n', 'g', 0, 0)))
#define JSX_SVG_19(a, b, c, d, e) ( \
  /* feComponentTransfer */ ((a) == JSX_QUAD('f', 'e', 'C', 'o') && (b) == JSX_QUAD('m', 'p', 'o', 'n') && (c) == JSX_QUAD('e', 'n', 't', 'T') && (d) == JSX_QUAD('r', 'a', 'n', 's') && (e) == JSX_QUAD('f', 'e', 'r', 0)))

/* The four bytes of the name at an offset. A position behind the name reads as zero. */
static inline uint32_t jsx_tag_quad(_array const uint8_t *name, uint32_t width, uint32_t at)
  _requires(name._length >= width && at <= 16U)
  _ensures((_specint)return == (at < width ? (_specint)name[at] : 0) * 16777216 +
    (at + 1U < width ? (_specint)name[at + 1U] : 0) * 65536 +
    (at + 2U < width ? (_specint)name[at + 2U] : 0) * 256 +
    (at + 3U < width ? (_specint)name[at + 3U] : 0))
{
  if (at >= width) return 0U;
  if (width - at >= 4U) return JSX_QUAD(name[at], name[at + 1U], name[at + 2U], name[at + 3U]);
  const uint8_t p = name[at];
  uint8_t q = 0U, r = 0U;
  if (at + 1U < width) q = name[at + 1U];
  if (at + 2U < width) r = name[at + 2U];
  return JSX_QUAD(p, q, r, 0U);
}

/* Whether a name of this width, given as its groups of four bytes, is in the set. */
static inline bool jsx_svg_name(uint32_t width, uint32_t a, uint32_t b, uint32_t c, uint32_t d, uint32_t e)
  _ensures(return == (
    (width == 1U && JSX_SVG_1(a)) ||
    (width == 3U && JSX_SVG_3(a)) ||
    (width == 4U && JSX_SVG_4(a)) ||
    (width == 5U && JSX_SVG_5(a, b)) ||
    (width == 6U && JSX_SVG_6(a, b)) ||
    (width == 7U && JSX_SVG_7(a, b)) ||
    (width == 8U && JSX_SVG_8(a, b)) ||
    (width == 9U && JSX_SVG_9(a, b, c)) ||
    (width == 11U && JSX_SVG_11(a, b, c)) ||
    (width == 12U && JSX_SVG_12(a, b, c)) ||
    (width == 13U && JSX_SVG_13(a, b, c, d)) ||
    (width == 14U && JSX_SVG_14(a, b, c, d)) ||
    (width == 16U && JSX_SVG_16(a, b, c, d)) ||
    (width == 17U && JSX_SVG_17(a, b, c, d, e)) ||
    (width == 18U && JSX_SVG_18(a, b, c, d, e)) ||
    (width == 19U && JSX_SVG_19(a, b, c, d, e))))
{
  switch (width) {
    case 1: return JSX_SVG_1(a);
    case 3: return JSX_SVG_3(a);
    case 4: return JSX_SVG_4(a);
    case 5: return JSX_SVG_5(a, b);
    case 6: return JSX_SVG_6(a, b);
    case 7: return JSX_SVG_7(a, b);
    case 8: return JSX_SVG_8(a, b);
    case 9: return JSX_SVG_9(a, b, c);
    case 11: return JSX_SVG_11(a, b, c);
    case 12: return JSX_SVG_12(a, b, c);
    case 13: return JSX_SVG_13(a, b, c, d);
    case 14: return JSX_SVG_14(a, b, c, d);
    case 16: return JSX_SVG_16(a, b, c, d);
    case 17: return JSX_SVG_17(a, b, c, d, e);
    case 18: return JSX_SVG_18(a, b, c, d, e);
    case 19: return JSX_SVG_19(a, b, c, d, e);
    default: return false;
  }
}

#endif

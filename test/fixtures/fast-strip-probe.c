#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "fast-strip.h"
#include "utf8.h"

/* `probe utf8 <hex> <size>` prints tmt_utf8_step(bytes, size, 0); bytes past size stay readable
 * so a check that reads beyond the given size changes the answer instead of going unnoticed. */
static int utf8_step_mode(const char *hex, const char *size_text) {
  uint8_t bytes[8] = { 0 };
  const size_t count = strlen(hex) / 2;
  const size_t size = (size_t)strtoul(size_text, NULL, 10);
  if (count == 0 || count > sizeof(bytes) || size == 0 || size > count) return 2;
  for (size_t i = 0; i < count; i++) {
    unsigned byte;
    if (sscanf(hex + 2 * i, "%2x", &byte) != 1) return 2;
    bytes[i] = (uint8_t)byte;
  }
  printf("%zu\n", tmt_utf8_step(bytes, size, 0));
  return 0;
}

int main(int argc, char **argv) {
  if (argc == 4 && strcmp(argv[1], "utf8") == 0) return utf8_step_mode(argv[2], argv[3]);
  if (argc != 2) return 2;
  const size_t size = strlen(argv[1]) / 2;
  uint8_t *source = malloc(size);
  char *output = malloc(size + 32);
  if (!source || !output) return 2;
  for (size_t i = 0; i < size; i++) {
    unsigned byte;
    if (sscanf(argv[1] + 2 * i, "%2x", &byte) != 1) return 2;
    source[i] = (uint8_t)byte;
  }

  size_t length = 0;
  bool edited = false;
  char *result = tmt_fast_strip_module(source, (uint32_t)size, 0, true, output, &length, &edited);
  if (result) {
    for (size_t i = 0; i < length; i++) printf("%02x", (unsigned)(uint8_t)result[i]);
  } else {
    puts("declined");
  }
  free(output);
  free(source);
  return 0;
}

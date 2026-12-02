#pragma once

#include <stdint.h>

/* One bit per pixel in each plane, from the Kairos workbench k· mark. */
enum { KAIROS_LOGO_SIZE = 48 };
static const struct {
    uint64_t background;
    uint64_t glyph;
} kairos_logo[KAIROS_LOGO_SIZE] = {
    {0x000ffffff000ULL, 0x000000000000ULL},
    {0x007ffffffe00ULL, 0x000000000000ULL},
    {0x01ffffffff80ULL, 0x000000000000ULL},
    {0x03ffffffffc0ULL, 0x000000000000ULL},
    {0x07ffffffffe0ULL, 0x000000000000ULL},
    {0x0ffffffffff0ULL, 0x000000000000ULL},
    {0x1ffffffffff8ULL, 0x000000000000ULL},
    {0x3ffffffffffcULL, 0x000000000000ULL},
    {0x3ffffffffffcULL, 0x000000000000ULL},
    {0x7ffffffffffeULL, 0x000000000000ULL},
    {0x7ffffffffffeULL, 0x0000001f8000ULL},
    {0x7ffffffffffeULL, 0x0000001e0000ULL},
    {0xffffffffffffULL, 0x0000001c0000ULL},
    {0xffffffffffffULL, 0x0000001c0000ULL},
    {0xffffffffffffULL, 0x0000001c0000ULL},
    {0xffffffffffffULL, 0x0000001c0000ULL},
    {0xffffffffffffULL, 0x0000001c0000ULL},
    {0xffffffffffffULL, 0x0000001c0000ULL},
    {0xffffffffffffULL, 0x0000001c0000ULL},
    {0xffffffffffffULL, 0x0000fe1c0000ULL},
    {0xffffffffffffULL, 0x0000fc1c0000ULL},
    {0xffffffffffffULL, 0x0000381c0000ULL},
    {0xffffffffffffULL, 0x00000c1c0000ULL},
    {0xffffffffffffULL, 0x0000061c0000ULL},
    {0xffffffffffffULL, 0x0000031c0000ULL},
    {0xffffffffffffULL, 0x0000019c0000ULL},
    {0xffffffffffffULL, 0x000003dc0000ULL},
    {0xffffffffffffULL, 0x000003fc0000ULL},
    {0xffffffffffffULL, 0x000007bc0000ULL},
    {0xffffffffffffULL, 0x00700f1c0000ULL},
    {0xffffffffffffULL, 0x00781e1c0000ULL},
    {0xffffffffffffULL, 0x00701e1c0000ULL},
    {0xffffffffffffULL, 0x00203c1c0000ULL},
    {0xffffffffffffULL, 0x0000781c0000ULL},
    {0xffffffffffffULL, 0x0000f03e0000ULL},
    {0xffffffffffffULL, 0x0003f0ff0000ULL},
    {0x7fffffffffffULL, 0x000000000000ULL},
    {0x7fffffffffffULL, 0x000000000000ULL},
    {0x7fffffffffffULL, 0x000000000000ULL},
    {0x3fffffffffffULL, 0x000000000000ULL},
    {0x3fffffffffffULL, 0x000000000000ULL},
    {0x1fffffffffffULL, 0x000000000000ULL},
    {0x0fffffffffffULL, 0x000000000000ULL},
    {0x07ffffffffffULL, 0x000000000000ULL},
    {0x03ffffffffffULL, 0x000000000000ULL},
    {0x01ffffffffffULL, 0x000000000000ULL},
    {0x007ffffffffeULL, 0x000000000000ULL},
    {0x000ffffffffcULL, 0x000000000000ULL},
};

#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

enum {
    KDU_TEXT = 1, KDU_BINARY, KDU_HEARTBEAT, KDU_PONG,
    KDU_HEADER = 7, KDU_MAX_RX = 8192, KDU_ID_BYTES = 16,
    KDU_HEARTBEAT_MS = 2500, KDU_PARTIAL_MS = 300,
};

typedef struct {
    size_t used;
    uint32_t last_byte_ms;
    uint8_t bytes[KDU_HEADER + KDU_MAX_RX];
} device_usb_parser_t;

static inline bool device_usb_hex_id(const uint8_t *data, size_t len)
{
    if (len != KDU_ID_BYTES) return false;
    for (size_t i = 0; i < len; ++i) {
        uint8_t c = data[i];
        if (!(('0' <= c && c <= '9') || ('a' <= c && c <= 'f') || ('A' <= c && c <= 'F'))) return false;
    }
    return true;
}

static inline bool device_usb_header(uint8_t *out, unsigned kind, size_t size)
{
    if (!size || size > UINT16_MAX || (kind != KDU_TEXT && kind != KDU_BINARY && kind != KDU_PONG)) return false;
    memcpy(out, "KDU6", 4);
    out[4] = kind;
    out[5] = (uint8_t)(size >> 8);
    out[6] = (uint8_t)size;
    return true;
}

/* Packet bytes remain valid until the caller supplies the next byte. */
static inline size_t device_usb_consume(device_usb_parser_t *p, uint8_t octet, uint32_t now)
{
    if (p->used && now - p->last_byte_ms >= KDU_PARTIAL_MS) p->used = 0;
    p->last_byte_ms = now;
    if (p->used < 4 && octet != (uint8_t)"KDU6"[p->used]) {
        p->used = 0;
        if (octet != 'K') return 0;
    }
    p->bytes[p->used++] = octet;
    if (p->used < KDU_HEADER) return 0;
    unsigned kind = p->bytes[4];
    size_t size = (size_t)p->bytes[5] << 8 | p->bytes[6];
    if (!size || size > KDU_MAX_RX || kind < KDU_TEXT || kind > KDU_HEARTBEAT ||
        (kind == KDU_HEARTBEAT && size != KDU_ID_BYTES)) {
        p->used = 0;
        return 0;
    }
    if (p->used < KDU_HEADER + size) return 0;
    p->used = 0;
    return size;
}

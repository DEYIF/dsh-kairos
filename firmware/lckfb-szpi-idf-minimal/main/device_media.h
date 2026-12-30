#pragma once

#include <stdbool.h>
#include <stdint.h>
#include <stddef.h>
#include <string.h>

/* The first 20 ms Opus packet is already held by the player. Wait at most
 * 60 ms for the remaining five packets of the gateway's 120 ms lead. */
static inline bool device_wifi_buffering(unsigned queued, uint32_t elapsed_ms)
{
    return queued < 5 && elapsed_ms < 60;
}

/* Both sequence number and timestamp use big endian, and wrap independently. */
static inline void device_write_u32(uint8_t *target, uint32_t value)
{
    target[0] = value >> 24;
    target[1] = value >> 16;
    target[2] = value >> 8;
    target[3] = value;
}

static inline unsigned device_frame_interval_ms(unsigned fps, unsigned bytes)
{
    /* Leave Wi-Fi airtime for interactive traffic, cap JPEG payload to 48 kB/s. */
    unsigned nominal = 1000 / (fps ? fps : 1);
    unsigned limited = (bytes + 47) / 48;
    return nominal > limited ? nominal : limited;
}

enum {
    DEVICE_VIDEO_FRAGMENT_TYPE = 10,
    DEVICE_VIDEO_HEADER = 13,
    DEVICE_VIDEO_CHUNK = 1024,
    DEVICE_VIDEO_MAX_JPEG = 24 * 1024,
    DEVICE_VIDEO_ACK_TIMEOUT_MS = 1500,
    DEVICE_VIDEO_MAX_AGE_MS = 800,
};

typedef struct {
    uint32_t pending;
    uint32_t since;
} device_video_window_t;

static inline uint32_t device_video_next_sequence(uint32_t seq)
{
    return seq == UINT32_MAX ? 1 : seq + 1;
}

/* Called under video_lock. Arm before the final write, since the ws event
 * task may receive the ACK before the video task returns from send_bin. */
static inline bool device_video_arm(device_video_window_t *window, uint32_t seq, uint32_t now)
{
    if (!seq || window->pending) return false;
    window->pending = seq;
    window->since = now;
    return true;
}

static inline bool device_video_complete(device_video_window_t *window, uint32_t seq)
{
    if (!seq || window->pending != seq) return false;
    window->pending = 0;
    return true;
}

static inline bool device_video_expire(device_video_window_t *window, uint32_t now)
{
    if (!window->pending || now - window->since < DEVICE_VIDEO_ACK_TIMEOUT_MS) return false;
    window->pending = 0;
    return true;
}

/* These are independent final binary messages. WebSocket continuation
 * frames cannot be interleaved with the application's audio data. */
static inline size_t device_video_pack(uint8_t *packet, size_t capacity,
                                        uint32_t seq, uint32_t captured_ms,
                                        const uint8_t *jpeg, size_t total, size_t offset)
{
    if (!packet || !jpeg || !seq || total == 0 || total > DEVICE_VIDEO_MAX_JPEG || offset >= total) return 0;
    size_t count = total - offset;
    if (count > DEVICE_VIDEO_CHUNK) count = DEVICE_VIDEO_CHUNK;
    if (capacity < DEVICE_VIDEO_HEADER + count) return 0;
    packet[0] = DEVICE_VIDEO_FRAGMENT_TYPE;
    device_write_u32(packet + 1, seq);
    device_write_u32(packet + 5, captured_ms);
    packet[9] = (uint8_t)(total >> 8);
    packet[10] = (uint8_t)total;
    packet[11] = (uint8_t)(offset >> 8);
    packet[12] = (uint8_t)offset;
    memcpy(packet + DEVICE_VIDEO_HEADER, jpeg + offset, count);
    return DEVICE_VIDEO_HEADER + count;
}

static inline bool device_video_can_send(bool active, uint32_t now, uint32_t captured,
                                          unsigned urgent, unsigned queued_audio)
{
    return active && now - captured < DEVICE_VIDEO_MAX_AGE_MS && !urgent && !queued_audio;
}

/* A short TLS write or a burst of Opus packets can span multiple RTOS ticks.
 * Pause this fragment while audio drains, within both the stall and frame budgets. */
static inline bool device_wifi_video_wait(bool active, uint32_t now, uint32_t captured, uint32_t blocked_at)
{
    return active && now - captured < DEVICE_VIDEO_MAX_AGE_MS && now - blocked_at < 120;
}

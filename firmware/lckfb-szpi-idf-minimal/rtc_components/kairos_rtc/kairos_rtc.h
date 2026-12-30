#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"

/* All callbacks except media_enabled execute on the peer owner task.
 * Payloads are borrowed, and may only be accessed during the callback.
 * Wire signaling remains on the authenticated device WebSocket. */
typedef struct {
    bool (*offer)(const char *sdp, size_t length);
    void (*opened)(void);
    void (*opus)(const uint8_t *packet, size_t length, uint32_t rtp_timestamp);
    void (*data)(bool video, bool binary, const uint8_t *bytes, size_t length);
    void (*tick)(void);
    void (*closed)(void);
    bool (*media_enabled)(void);
} kairos_rtc_callbacks_t;

esp_err_t kairos_rtc_init(kairos_rtc_callbacks_t handlers);
bool kairos_rtc_start(void);
bool kairos_rtc_answer(const char *sdp, size_t length);
bool kairos_rtc_ready(void);
void kairos_rtc_stop(void);
void kairos_rtc_clear_media(void);
uint32_t kairos_rtc_tx_dropped(void);

/* seq counts captured 20 ms Opus frames, not bytes or PCM samples.
 * Binary channels carry media, text channels carry control and receipts. */
bool kairos_rtc_send_opus(const uint8_t *packet, size_t length, uint32_t seq);
bool kairos_rtc_send_data(bool video, bool binary, const uint8_t *bytes, size_t length);

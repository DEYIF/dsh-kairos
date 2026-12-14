#pragma once

#include <stddef.h>
#include <stdint.h>

#include "esp_err.h"

#define DEVICE_OPUS_SAMPLES 320
#define DEVICE_OPUS_MAX_PACKET 1275

esp_err_t device_opus_init(void);
void device_opus_reset_rx(void);
void device_opus_reset_tx(void);
esp_err_t device_opus_encode(const int16_t *pcm, uint8_t *packet, size_t capacity, size_t *length);
esp_err_t device_opus_decode(const uint8_t *packet, size_t length, int16_t *pcm);

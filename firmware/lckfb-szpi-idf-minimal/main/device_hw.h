#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "esp_err.h"

#define DEVICE_HW_AUDIO_RATE 16000
#define DEVICE_HW_AUDIO_MAX_SAMPLES 1024
#define DEVICE_HW_AUDIO_WRITE_MAX_SAMPLES 320

esp_err_t device_hw_init(void);
bool device_hw_audio_ready(void);
bool device_hw_camera_ready(void);
bool device_hw_display_ready(void);

/* Enable the AFE feeder only while a capture session needs microphone data. */
void device_hw_audio_capture(bool enabled);
/* Revoke access immediately; perform the physical shutdown on its own task. */
void device_hw_set_privacy(bool blocked);
esp_err_t device_hw_power_down(void);
void device_hw_acoustic_levels(unsigned *mic, unsigned *reference, unsigned *similarity);
/* Call from one capture task. Returns processed 16 kHz mono PCM and its VAD state. */
esp_err_t device_hw_audio_read(int16_t *pcm, size_t capacity_samples,
                               size_t *samples_read, bool *speech);
/* Start a new output after any previous DMA buffers have drained in silence. */
esp_err_t device_hw_audio_start(void);
/* Immediately disable the amplifier while leaving capture and AEC running. */
esp_err_t device_hw_audio_stop(void);
/* Call from one playback task with at most 20 ms of 16 kHz mono PCM. */
esp_err_t device_hw_audio_write(const int16_t *pcm, size_t samples);
/* The caller owns the JPEG buffer and releases it with free(). */
esp_err_t device_hw_capture_jpeg(uint8_t **buf, size_t *len);
/* Same as device_hw_capture_jpeg with an explicit JPEG quality in [20, 90]. */
esp_err_t device_hw_capture_jpeg_quality(int quality, uint8_t **buf, size_t *len);
/* Timestamp is the first DMA buffer time in the esp_timer boot clock. */
esp_err_t device_hw_capture_frame(int quality, uint8_t **buf, size_t *len, uint32_t *captured_ms);
void device_hw_camera_sleep(void);
bool device_hw_camera_active(void);
void device_hw_audio_duck(bool enabled);
esp_err_t device_hw_display(const char *status);

typedef struct {
    float pitch;  /* Radians. */
    float roll;   /* Radians. */
    float acceleration_g;
} device_hw_attitude_t;

/* Read a fresh accelerometer sample. ESP_ERR_NOT_FINISHED means no fresh data. */
esp_err_t device_hw_attitude_read(device_hw_attitude_t *attitude);
/* Call from the status task, regardless of the current autonomous mode. */
void device_hw_poll_controls(void);

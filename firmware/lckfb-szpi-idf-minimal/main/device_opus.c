#include "device_opus.h"

#include "device_hw.h"
#include "esp_log.h"
#include "esp_opus_dec.h"
#include "esp_opus_enc.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"

enum {
    PCM_BYTES = DEVICE_OPUS_SAMPLES * sizeof(int16_t),
    VOICE_BITRATE = 24000,
};

_Static_assert(DEVICE_OPUS_SAMPLES == DEVICE_HW_AUDIO_RATE / 50, "Opus frames must be 20 ms");

static const char *TAG = "kairos_opus";
static void *decoder;
static void *encoder;
static SemaphoreHandle_t decoder_lock;
static SemaphoreHandle_t encoder_lock;

esp_err_t device_opus_init(void)
{
    if (encoder != NULL && decoder != NULL) {
        return ESP_OK;
    }
    esp_opus_enc_config_t encode = {
        .sample_rate = DEVICE_HW_AUDIO_RATE,
        .channel = 1,
        .bits_per_sample = 16,
        .bitrate = VOICE_BITRATE,
        .frame_duration = ESP_OPUS_ENC_FRAME_DURATION_20_MS,
        .application_mode = ESP_OPUS_ENC_APPLICATION_VOIP,
        .complexity = 2,
        .enable_vbr = true,
    };
    esp_opus_dec_cfg_t decode = {
        .sample_rate = DEVICE_HW_AUDIO_RATE,
        .channel = 1,
        .frame_duration = ESP_OPUS_DEC_FRAME_DURATION_20_MS,
        .self_delimited = false,
    };
    esp_audio_err_t result = esp_opus_enc_open(&encode, sizeof(encode), &encoder);
    if (result != ESP_AUDIO_ERR_OK) {
        ESP_LOGE(TAG, "encoder open failed: %d", result);
        return ESP_FAIL;
    }
    result = esp_opus_dec_open(&decode, sizeof(decode), &decoder);
    if (result != ESP_AUDIO_ERR_OK) {
        ESP_LOGE(TAG, "decoder open failed: %d", result);
        esp_opus_enc_close(encoder);
        encoder = NULL;
        return ESP_FAIL;
    }
    encoder_lock = xSemaphoreCreateMutex();
    decoder_lock = xSemaphoreCreateMutex();
    if (encoder_lock == NULL || decoder_lock == NULL) {
        if (encoder_lock != NULL) {
            vSemaphoreDelete(encoder_lock);
        }
        if (decoder_lock != NULL) {
            vSemaphoreDelete(decoder_lock);
        }
        esp_opus_enc_close(encoder);
        esp_opus_dec_close(decoder);
        encoder = NULL;
        decoder = NULL;
        return ESP_ERR_NO_MEM;
    }
    return ESP_OK;
}

void device_opus_reset_rx(void)
{
    if (decoder != NULL && xSemaphoreTake(decoder_lock, portMAX_DELAY) == pdTRUE) {
        esp_audio_err_t result = esp_opus_dec_reset(decoder);
        if (result != ESP_AUDIO_ERR_OK) {
            ESP_LOGW(TAG, "decoder reset failed: %d", result);
        }
        xSemaphoreGive(decoder_lock);
    }
}

void device_opus_reset_tx(void)
{
    if (encoder != NULL && xSemaphoreTake(encoder_lock, portMAX_DELAY) == pdTRUE) {
        esp_audio_err_t result = esp_opus_enc_reset(encoder);
        if (result != ESP_AUDIO_ERR_OK) {
            ESP_LOGW(TAG, "encoder reset failed: %d", result);
        }
        xSemaphoreGive(encoder_lock);
    }
}

esp_err_t device_opus_encode(const int16_t *pcm, uint8_t *packet, size_t capacity, size_t *length)
{
    if (pcm == NULL || packet == NULL || length == NULL || capacity == 0 || capacity > DEVICE_OPUS_MAX_PACKET) {
        return ESP_ERR_INVALID_ARG;
    }
    *length = 0;
    if (encoder == NULL || xSemaphoreTake(encoder_lock, portMAX_DELAY) != pdTRUE) {
        return ESP_ERR_INVALID_STATE;
    }
    esp_audio_enc_in_frame_t input = {.buffer = (uint8_t *)pcm, .len = PCM_BYTES};
    esp_audio_enc_out_frame_t output = {.buffer = packet, .len = capacity};
    esp_audio_err_t result = esp_opus_enc_process(encoder, &input, &output);
    xSemaphoreGive(encoder_lock);
    if (result != ESP_AUDIO_ERR_OK || output.encoded_bytes == 0 || output.encoded_bytes > capacity) {
        return ESP_FAIL;
    }
    *length = output.encoded_bytes;
    return ESP_OK;
}

esp_err_t device_opus_decode(const uint8_t *packet, size_t length, int16_t *pcm)
{
    if (packet == NULL || pcm == NULL || length == 0 || length > DEVICE_OPUS_MAX_PACKET) {
        return ESP_ERR_INVALID_ARG;
    }
    if (decoder == NULL || xSemaphoreTake(decoder_lock, portMAX_DELAY) != pdTRUE) {
        return ESP_ERR_INVALID_STATE;
    }
    esp_audio_dec_in_raw_t input = {.buffer = (uint8_t *)packet, .len = length};
    esp_audio_dec_out_frame_t output = {.buffer = (uint8_t *)pcm, .len = PCM_BYTES};
    esp_audio_dec_info_t info = {0};
    esp_audio_err_t result = esp_opus_dec_decode(decoder, &input, &output, &info);
    xSemaphoreGive(decoder_lock);
    if (result != ESP_AUDIO_ERR_OK || input.consumed != length || output.decoded_size != PCM_BYTES) {
        return ESP_FAIL;
    }
    return ESP_OK;
}

#include "device_session.h"

#include <math.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "cJSON.h"
#include "device_hw.h"
#include "device_button.h"
#include "device_opus.h"
#include "device_voice_gate.h"
#if KAIROS_USB_SERIAL
#include "device_usb.h"
#define DEVICE_FW "duplex-6-usb"
#define DEVICE_TRANSPORT "\"transport\":\"usb\","
#else
#include "device_wifi.h"
#include "esp_wifi.h"
#include "esp_websocket_client.h"
#include "kairos_secrets.h"
#ifndef KAIROS_WIFI_URL
#define KAIROS_WIFI_URL KAIROS_DEVICE_GATEWAY_URL
#endif
#if KAIROS_WEBRTC
#include "kairos_rtc.h"
#include "device_rtc_play.h"
#define DEVICE_FW "duplex-8-webrtc"
#define DEVICE_TRANSPORT "\"transport\":\"webrtc\","
static device_rtc_play_t rtc_play;
static uint32_t rtc_rx, rtc_lost, rtc_late;
static uint8_t *rtc_sdp;
static atomic_bool signaling;
#else
#define DEVICE_FW "duplex-7-wifi"
#define DEVICE_TRANSPORT "\"transport\":\"wifi\","
#endif
#endif
#include "driver/gpio.h"
#include "esp_event.h"
#include "esp_app_desc.h"
#include "device_media.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "esp_system.h"
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/queue.h"
#include "freertos/task.h"

#define RATE 16000
#define CHUNK 320
#define HEADER 5
#define PREROLL (RATE * 320 / 1000)
#define PLAYBACK_NEAR_END_RMS 520
#define IDLE_NEAR_END_RMS 180
#define SPEECH_CONTINUATION_RMS 60
#define PLAYBACK_VOICE_MS 96
#define MAX_SENSE_SECONDS 8
#define MAX_SENSE_FRAMES 6
#define ENROLLMENT_PROMPT_MS 26000
#define ENROLLMENT_VOICE_SECONDS 4

static const char *TAG = "kairos-session";
static void local_stop(void);
#if !KAIROS_USB_SERIAL
static esp_websocket_client_handle_t socket_client;
static atomic_bool wifi_ready;
static atomic_uint playback_stalls, max_audio_send_ms;
#endif
static char boot_id[17];
static char build_id[CONFIG_APP_RETRIEVE_LEN_ELF_SHA + 1];
static atomic_bool autonomous;
static atomic_bool stopping;
static TaskHandle_t power_task_handle;
static TaskHandle_t mode_task_handle;
static TaskHandle_t play_task_handle;
static TaskHandle_t capture_task_handle;
static TaskHandle_t uplink_task_handle;
static TaskHandle_t button_task_handle;
static atomic_uint stopped_play, stopped_sense, stopped_speech, stopped_session;
static atomic_uint stopped_samples, stopped_generation;
static atomic_bool online;
static atomic_bool opus_enabled;
static bool opus_ready;
static atomic_bool stream_audio;
static atomic_bool frame_clock;
static atomic_uint playback_generation;
static atomic_uint playback_samples;
static atomic_uint capture_epoch;
static atomic_uint uplink_overruns, jpeg_sent, jpeg_dropped;
static atomic_uint audio_encode_errors, audio_send_errors;
static atomic_uint video_timeouts, video_acks, video_preempted, max_video_send_ms;
static atomic_uint urgent_writers;
static atomic_bool video_chunks;
static atomic_uint video_epoch;
static portMUX_TYPE video_lock = portMUX_INITIALIZER_UNLOCKED;
static device_video_window_t video_window;

static void reset_video(void)
{
    atomic_fetch_add(&video_epoch, 1);
    portENTER_CRITICAL(&video_lock);
    video_window = (device_video_window_t){0};
    portEXIT_CRITICAL(&video_lock);
}
static QueueHandle_t uplink_queue;
static atomic_uint playing;
static atomic_uint playback_audio_id;
static atomic_uint playback_audio_started_ms;
static atomic_uint speaking;
static atomic_uint sense_id;
static atomic_uint sense_samples;
static atomic_uint sense_audio_error;
static atomic_bool sense_audio_armed;
static atomic_uint enrollment_capture;
static atomic_uint connection;
static QueueHandle_t playback_queue;
static QueueHandle_t sense_queue;
static atomic_bool video_streaming;
static atomic_uint video_fps = 2;
static atomic_uint video_quality = 68;
static TaskHandle_t video_task_handle;

enum media_type { PLAY_PCM = 1, SENSE_PCM, SENSE_JPEG, SPEECH_PCM, PLAY_OPUS, SPEECH_OPUS, VIDEO_JPEG,
                  VIDEO_CLOCK_JPEG, CONTINUOUS_OPUS };

static uint32_t clock_ms(void)
{
    return (uint32_t)(esp_timer_get_time() / 1000);
}

struct playback_item {
    uint32_t id;
    unsigned generation;
    uint32_t total_samples;
    uint16_t length;
    bool opus;
    union {
        uint8_t packet[DEVICE_OPUS_MAX_PACKET];
        int16_t pcm[CHUNK];
    };
};

struct sense_job {
    uint32_t id;
    unsigned frames, seconds, connection;
};

enum enrollment_modality { ENROLLMENT_VOICE, ENROLLMENT_FACE };

struct enrollment_prompt {
    uint32_t id;
    uint32_t expires_ms;
    unsigned connection;
    enum enrollment_modality modality;
    bool shown;
};

static struct enrollment_prompt enrollment;
static portMUX_TYPE enrollment_lock = portMUX_INITIALIZER_UNLOCKED;

static uint32_t read_id(const uint8_t *data)
{
    return ((uint32_t)data[1] << 24) | ((uint32_t)data[2] << 16) |
           ((uint32_t)data[3] << 8) | data[4];
}

static void write_header(uint8_t *data, enum media_type type, uint32_t id)
{
    data[0] = type;
    data[1] = id >> 24;
    data[2] = id >> 16;
    data[3] = id >> 8;
    data[4] = id;
}

static bool send_text(const char *json)
{
    int length = strlen(json);
    atomic_fetch_add(&urgent_writers, 1);
#if KAIROS_USB_SERIAL
    bool sent = device_usb_send(KDU_TEXT, (const uint8_t *)json, length);
#elif KAIROS_WEBRTC
    bool sent = kairos_rtc_send_data(false, false, (const uint8_t *)json, length);
#else
    bool sent = esp_websocket_client_is_connected(socket_client) &&
                esp_websocket_client_send_text(socket_client, json, length, pdMS_TO_TICKS(1000)) == length;
#endif
    atomic_fetch_sub(&urgent_writers, 1);
    return sent;
}

static bool send_bytes_timeout(const uint8_t *bytes, size_t length, uint32_t timeout_ms)
{
#if KAIROS_USB_SERIAL
    (void)timeout_ms;
    return device_usb_send(KDU_BINARY, bytes, length);
#elif KAIROS_WEBRTC
    (void)timeout_ms;
    if (length <= HEADER || !device_hw_display_ready() || !atomic_load(&online) ||
        !atomic_load(&autonomous)) return false;
    if (bytes[0] == CONTINUOUS_OPUS) {
        return kairos_rtc_send_opus(bytes + HEADER, length - HEADER, read_id(bytes));
    }
    return kairos_rtc_send_data(bytes[0] == DEVICE_VIDEO_FRAGMENT_TYPE, true, bytes, length);
#else
    return device_hw_display_ready() && atomic_load(&online) && atomic_load(&autonomous) &&
           esp_websocket_client_send_bin(socket_client, (const char *)bytes, length, pdMS_TO_TICKS(timeout_ms)) == (int)length;
#endif
}

static bool send_bytes(const uint8_t *bytes, size_t length)
{
    atomic_fetch_add(&urgent_writers, 1);
#if !KAIROS_USB_SERIAL
    uint32_t before = clock_ms();
#endif
    bool sent = send_bytes_timeout(bytes, length, 1200);
    atomic_fetch_sub(&urgent_writers, 1);
#if !KAIROS_USB_SERIAL
    unsigned elapsed = clock_ms() - before;
    unsigned peak = atomic_load(&max_audio_send_ms);
    while (elapsed > peak && !atomic_compare_exchange_weak(&max_audio_send_ms, &peak, elapsed)) {}
#endif
    if (!sent) atomic_fetch_add(&audio_send_errors, 1);
    return sent;
}

static portMUX_TYPE display_status_lock = portMUX_INITIALIZER_UNLOCKED;
static char custom_display_status[24] = "";
static uint32_t custom_display_until_ms = 0;

static void set_custom_display_status(const char *text, uint32_t ttl_ms)
{
    char clean[sizeof(custom_display_status)] = "";
    if (text) {
        size_t out = 0;
        for (size_t i = 0; text[i] && out + 1 < sizeof(clean); ++i) {
            unsigned char c = (unsigned char)text[i];
            if (c >= 0x20 && c <= 0x7e) clean[out++] = (char)c;
        }
        clean[out] = '\0';
    }
    uint32_t until = clean[0] ? (uint32_t)(esp_timer_get_time() / 1000) + ttl_ms : 0;
    portENTER_CRITICAL(&display_status_lock);
    strcpy(custom_display_status, clean);
    custom_display_until_ms = until;
    portEXIT_CRITICAL(&display_status_lock);
}

static bool send_status(const char *type, uint32_t id, const char *status, const char *error)
{
    char json[230];
    if (error) {
        snprintf(json, sizeof(json), "{\"type\":\"%s\",\"id\":%lu,\"status\":\"%s\",\"error\":\"%s\"}",
                 type, (unsigned long)id, status, error);
    } else if (status) {
        snprintf(json, sizeof(json), "{\"type\":\"%s\",\"id\":%lu,\"status\":\"%s\"}",
                 type, (unsigned long)id, status);
    } else {
        snprintf(json, sizeof(json), "{\"type\":\"%s\",\"id\":%lu}", type, (unsigned long)id);
    }
    return atomic_load(&online) && send_text(json);
}

static struct enrollment_prompt current_enrollment(void)
{
    portENTER_CRITICAL(&enrollment_lock);
    struct enrollment_prompt prompt = enrollment;
    portEXIT_CRITICAL(&enrollment_lock);
    return prompt;
}

static void clear_enrollment(uint32_t id)
{
    portENTER_CRITICAL(&enrollment_lock);
    if (!id || enrollment.id == id) enrollment = (struct enrollment_prompt){0};
    portEXIT_CRITICAL(&enrollment_lock);
    if (!id) atomic_store(&enrollment_capture, 0);
    else atomic_compare_exchange_strong(&enrollment_capture, &id, 0);
}

static bool send_pcm(enum media_type type, uint32_t id, const int16_t *pcm, size_t count)
{
    uint8_t packet[HEADER + DEVICE_HW_AUDIO_MAX_SAMPLES * sizeof(int16_t)];
    write_header(packet, type, id);
    memcpy(packet + HEADER, pcm, count * sizeof(int16_t));
    return send_bytes(packet, HEADER + count * sizeof(int16_t));
}

struct speech_encoder {
    int16_t samples[CHUNK];
    size_t used;
    uint32_t stream_seq;
};

static bool send_speech(struct speech_encoder *encoder, uint32_t id, const int16_t *data, size_t count)
{
    if (!atomic_load(&opus_enabled)) return send_pcm(SPEECH_PCM, id, data, count);
    while (count) {
        size_t remaining = CHUNK - encoder->used;
        size_t take = remaining < count ? remaining : count;
        memcpy(encoder->samples + encoder->used, data, take * sizeof(*data));
        encoder->used += take;
        data += take;
        count -= take;
        if (encoder->used == CHUNK) {
            uint8_t packet[HEADER + 1275];
            size_t length = 0;
            if (id) write_header(packet, SPEECH_OPUS, id);
            else write_header(packet, CONTINUOUS_OPUS, ++encoder->stream_seq);
            esp_err_t err = device_opus_encode(encoder->samples, packet + HEADER, sizeof(packet) - HEADER, &length);
            encoder->used = 0;
            if (err != ESP_OK) {
                atomic_fetch_add(&audio_encode_errors, 1);
                return false;
            }
            if (!send_bytes(packet, HEADER + length)) return false;
        }
    }
    return true;
}

static bool live_sense(struct sense_job job)
{
    return device_hw_display_ready() && (atomic_load(&autonomous) || atomic_load(&enrollment_capture) == job.id) &&
           atomic_load(&online) && atomic_load(&connection) == job.connection &&
           atomic_load(&sense_id) == job.id;
}

static uint32_t speech_mean_square(const int16_t *pcm, size_t samples)
{
    int64_t energy = 0;
    for (size_t i = 0; i < samples; ++i) {
        int32_t sample = pcm[i];
        energy += sample * sample;
    }
    return energy / samples;
}

static void log_playback_voice(uint32_t id, const char *event, const device_voice_gate_t *gate)
{
    const unsigned duration = gate->samples * 1000 / RATE;
    int32_t elapsed = -1;
    int32_t onset = -1;
    if (id == atomic_load(&playback_audio_id)) {
        const uint32_t now = esp_timer_get_time() / 1000;
        elapsed = now - atomic_load(&playback_audio_started_ms);
        onset = elapsed - (int32_t)duration;
    }
    ESP_LOGI(TAG, "play %lu %s, audio=%ld ms onset~%ld ms voiced=%u ms frames=%u peak-rms=%u",
             (unsigned long)id, event, (long)elapsed, (long)onset, duration,
             gate->frames, (unsigned)sqrtf(gate->peak_mean_square));
}

static void report_playback(uint32_t id, const char *status, unsigned generation, unsigned samples)
{
    char json[230];
    snprintf(json, sizeof(json),
             "{\"type\":\"play.done\",\"id\":%lu,\"status\":\"%s\",\"samples\":%u,"
             "\"generation\":%u,\"clockMs\":%lu}",
             (unsigned long)id, status, samples, generation, (unsigned long)clock_ms());
    if (atomic_load(&online)) send_text(json);
}

static void finish_play(uint32_t id, const char *status, const char *error)
{
    unsigned generation = atomic_load(&playback_generation);
    unsigned samples = atomic_load(&playback_samples);
    if (!atomic_compare_exchange_strong(&playing, &id, 0)) return;
    device_hw_audio_stop();
    ESP_LOGI(TAG, "play %lu %s", (unsigned long)id, status);
    if (error) send_status("play.done", id, status, error);
    else report_playback(id, status, generation, samples);
}

static void request_enrollment(uint32_t id, const char *modality)
{
    bool voice = modality && strcmp(modality, "voice") == 0;
    bool face = modality && strcmp(modality, "face") == 0;
    if (atomic_load(&autonomous) || (!voice && !face) || !device_hw_display_ready() ||
        (voice && !device_hw_audio_ready()) || (face && !device_hw_camera_ready())) {
        send_status("enroll.confirm", id, "failed", "enrollment unavailable");
        return;
    }
    uint32_t expires_ms = (uint32_t)(esp_timer_get_time() / 1000) + ENROLLMENT_PROMPT_MS;
    portENTER_CRITICAL(&enrollment_lock);
    bool free = !enrollment.id && !atomic_load(&sense_id) && !atomic_load(&playing) && !atomic_load(&speaking);
    if (free) {
        enrollment = (struct enrollment_prompt) {
            .id = id, .expires_ms = expires_ms, .connection = atomic_load(&connection),
            .modality = voice ? ENROLLMENT_VOICE : ENROLLMENT_FACE,
        };
    }
    portEXIT_CRITICAL(&enrollment_lock);
    if (!free) send_status("enroll.confirm", id, "failed", "ESP32 busy");
}

static bool confirm_enrollment(void)
{
    uint32_t now_ms = esp_timer_get_time() / 1000;
    portENTER_CRITICAL(&enrollment_lock);
    struct enrollment_prompt prompt = enrollment;
    bool ready = prompt.id && prompt.shown && (int32_t)(prompt.expires_ms - now_ms) > 0;
    bool same_connection = prompt.connection == atomic_load(&connection) && atomic_load(&online);
    uint32_t idle = 0;
    bool accepted = ready && same_connection && atomic_compare_exchange_strong(&sense_id, &idle, prompt.id);
    if (accepted) {
        atomic_store(&enrollment_capture, prompt.id);
        enrollment = (struct enrollment_prompt){0};
    }
    portEXIT_CRITICAL(&enrollment_lock);
    if (!accepted) return prompt.id != 0;

    bool voice = prompt.modality == ENROLLMENT_VOICE;
    struct sense_job job = {
        .id = prompt.id, .frames = voice ? 0 : 1, .seconds = voice ? ENROLLMENT_VOICE_SECONDS : 0,
        .connection = prompt.connection,
    };
    if (send_status("enroll.confirm", prompt.id, "ok", NULL) && xQueueSend(sense_queue, &job, 0) == pdTRUE) return true;
    uint32_t failed_id = prompt.id;
    atomic_compare_exchange_strong(&sense_id, &failed_id, 0);
    clear_enrollment(prompt.id);
    send_status("sense.done", prompt.id, "failed", "enrollment capture unavailable");
    return true;
}

static void on_command(const uint8_t *bytes, size_t length)
{
    cJSON *root = cJSON_ParseWithLength((const char *)bytes, length);
    if (!root) return;
    const cJSON *type_item = cJSON_GetObjectItemCaseSensitive(root, "type");
    const char *type = cJSON_GetStringValue(type_item);
    const cJSON *id_item = cJSON_GetObjectItemCaseSensitive(root, "id");
    double number = cJSON_IsNumber(id_item) ? id_item->valuedouble : 0;
    uint32_t id = number >= 1 && number <= UINT32_MAX && floor(number) == number ? (uint32_t)number : 0;

    if (type && strcmp(type, "hello.ack") == 0) {
        atomic_store(&opus_enabled, opus_ready && cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(root, "opus")));
        atomic_store(&frame_clock, cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(root, "frameClock")));
        atomic_store(&video_chunks, cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(root, "videoChunks")));
        reset_video();
        atomic_store(&stream_audio, atomic_load(&opus_enabled) &&
                     cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(root, "audioStream")));
        atomic_store(&online, true);
        char status[70];
        snprintf(status, sizeof(status), "{\"type\":\"state\",\"autonomous\":%s}",
                 atomic_load(&autonomous) ? "true" : "false");
        send_text(status);
        ESP_LOGI(TAG, "gateway ready stream=%d chunks=%d", atomic_load(&stream_audio), atomic_load(&video_chunks));
    } else if (type && strcmp(type, "clock.ping") == 0 && atomic_load(&online)) {
        char pong[768];
        char link[236] = "";
#if !KAIROS_USB_SERIAL
        int rssi = 0;
        if (esp_wifi_sta_get_rssi(&rssi) != ESP_OK) rssi = 0;
        snprintf(link, sizeof(link), ",\"wifiRssiDbm\":%d,\"maxAudioSendMs\":%u,\"playbackStalls\":%u",
                 rssi, atomic_load(&max_audio_send_ms), atomic_load(&playback_stalls));
#if KAIROS_WEBRTC
        size_t used = strlen(link);
        snprintf(link + used, sizeof(link) - used,
                 ",\"rtcRx\":%lu,\"rtcLost\":%lu,\"rtcLate\":%lu,\"rtcTxDropped\":%lu",
                 (unsigned long)rtc_rx, (unsigned long)rtc_lost, (unsigned long)rtc_late,
                 (unsigned long)kairos_rtc_tx_dropped());
#endif
#endif
        snprintf(pong, sizeof(pong), "{\"type\":\"clock.pong\",\"id\":%lu,\"clockMs\":%lu,"
                 "\"dmaLargest\":%u,\"internalFree\":%u,\"wsStackLeft\":%u,"
                 "\"audioOverruns\":%u,\"framesSent\":%u,\"framesDropped\":%u,"
                 "\"audioEncodeErrors\":%u,\"audioSendErrors\":%u,\"videoAckTimeouts\":%u,"
                 "\"videoAcks\":%u,\"videoPreempted\":%u,\"maxVideoSendMs\":%u%s}",
                 (unsigned long)id, (unsigned long)clock_ms(),
                 (unsigned)heap_caps_get_largest_free_block(MALLOC_CAP_DMA),
                 (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT),
                 (unsigned)uxTaskGetStackHighWaterMark(NULL),
                 atomic_load(&uplink_overruns), atomic_load(&jpeg_sent), atomic_load(&jpeg_dropped),
                 atomic_load(&audio_encode_errors), atomic_load(&audio_send_errors), atomic_load(&video_timeouts),
                 atomic_load(&video_acks), atomic_load(&video_preempted), atomic_load(&max_video_send_ms), link);
        send_text(pong);
    } else if (type && strcmp(type, "video.ack") == 0 && atomic_load(&video_chunks)) {
        portENTER_CRITICAL(&video_lock);
        bool accepted = device_video_complete(&video_window, id);
        portEXIT_CRITICAL(&video_lock);
        if (accepted) atomic_fetch_add(&video_acks, 1);
    } else if (type && strcmp(type, "video.start") == 0 && atomic_load(&online) && atomic_load(&autonomous)) {
        const cJSON *fps_item = cJSON_GetObjectItemCaseSensitive(root, "fps");
        const cJSON *quality_item = cJSON_GetObjectItemCaseSensitive(root, "quality");
        unsigned fps = cJSON_IsNumber(fps_item) ? (unsigned)fps_item->valueint : 2;
        unsigned quality = cJSON_IsNumber(quality_item) ? (unsigned)quality_item->valueint : 60;
        if (fps < 1) fps = 1;
        if (fps > 2) fps = 2;
        if (quality < 20) quality = 20;
        if (quality > 72) quality = 72;
        atomic_store(&video_fps, fps);
        atomic_store(&video_quality, quality);
        atomic_store(&video_streaming, true);
        if (video_task_handle) xTaskNotifyGive(video_task_handle);
        ESP_LOGI(TAG, "video stream start fps=%u quality=%u", fps, quality);
    } else if (type && strcmp(type, "display.status") == 0) {
        const char *text = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(root, "text"));
        set_custom_display_status(text, 20000);
    } else if (type && strcmp(type, "video.stop") == 0) {
        atomic_store(&video_streaming, false);
        reset_video();
        if (!atomic_load(&sense_id)) device_hw_camera_sleep();
        ESP_LOGI(TAG, "video stream stop");
    } else if (type && id && atomic_load(&online)) {
        if (strcmp(type, "enroll.request") == 0) {
            request_enrollment(id, cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(root, "modality")));
        } else if (strcmp(type, "sense") == 0) {
            const cJSON *frames = cJSON_GetObjectItemCaseSensitive(root, "frames");
            const cJSON *seconds = cJSON_GetObjectItemCaseSensitive(root, "seconds");
            struct sense_job job = {
                .id = id,
                .frames = cJSON_IsNumber(frames) && frames->valueint >= 0 && frames->valueint <= MAX_SENSE_FRAMES ? frames->valueint : 5,
                .seconds = cJSON_IsNumber(seconds) && seconds->valueint >= 0 && seconds->valueint <= MAX_SENSE_SECONDS ? seconds->valueint : 5,
                .connection = atomic_load(&connection),
            };
            uint32_t idle = 0;
            if (!atomic_load(&autonomous)) {
                send_status("sense.done", id, "failed", "privacy mode");
            } else if (current_enrollment().id || !atomic_compare_exchange_strong(&sense_id, &idle, id)) {
                send_status("sense.done", id, "failed", "sensor busy");
            } else if (xQueueSend(sense_queue, &job, 0) != pdTRUE) {
                atomic_store(&sense_id, 0);
                send_status("sense.done", id, "failed", "sensor queue full");
            }
        } else if (strcmp(type, "play") == 0) {
            uint32_t previous = atomic_load(&playing);
#if KAIROS_WEBRTC
            const cJSON *origin = cJSON_GetObjectItemCaseSensitive(root, "rtpTimestamp");
            if (!cJSON_IsNumber(origin) || origin->valuedouble < 0 || origin->valuedouble > UINT32_MAX ||
                floor(origin->valuedouble) != origin->valuedouble) {
                send_status("play.done", id, "failed", "invalid Opus audio");
                cJSON_Delete(root);
                return;
            }
#endif
            if (!atomic_load(&autonomous)) send_status("play.done", id, "failed", "privacy mode");
            else if (!device_hw_audio_ready()) send_status("play.done", id, "failed", "speaker unavailable");
            else if (previous != 0 || current_enrollment().id || atomic_load(&enrollment_capture)) {
                send_status("play.done", id, "failed", "speaker busy");
            }
            else {
                xQueueReset(playback_queue);
                atomic_store(&playback_audio_id, 0);
                atomic_fetch_add(&playback_generation, 1);
                atomic_store(&playback_samples, 0);
                atomic_store(&playing, id);
                if (!atomic_load(&autonomous)) finish_play(id, "interrupted", NULL);
#if KAIROS_WEBRTC
                else {
                    rtc_play = (device_rtc_play_t){ .id = id, .next_timestamp = (uint32_t)origin->valuedouble };
                    char ready[64];
                    snprintf(ready, sizeof(ready), "{\"type\":\"play.ready\",\"id\":%lu}", (unsigned long)id);
                    if (!send_text(ready)) finish_play(id, "failed", "speaker busy");
                }
#endif
            }
        } else if (strcmp(type, "play.end") == 0 && atomic_load(&playing) == id) {
            const cJSON *samples = cJSON_GetObjectItemCaseSensitive(root, "samples");
#if KAIROS_WEBRTC
            if (!cJSON_IsNumber(samples) || samples->valueint <= 0 || samples->valueint % RTC_PCM ||
                id != rtc_play.id || rtc_play.expected) {
                finish_play(id, "failed", "playback sample count mismatch");
            } else {
                rtc_play.expected = (uint32_t)samples->valueint / RTC_PCM;
                rtc_play.ended_ms = clock_ms();
            }
#else
            struct playback_item item = {
                .id = id,
                .generation = atomic_load(&playback_generation),
                .total_samples = cJSON_IsNumber(samples) && samples->valueint > 0 ? samples->valueint : 0,
            };
            if (xQueueSend(playback_queue, &item, 0) != pdTRUE) finish_play(id, "failed", "playback buffer full");
#endif
        } else if (strcmp(type, "cancel") == 0) {
            finish_play(id, "interrupted", NULL);
            uint32_t sense = id;
            if (atomic_compare_exchange_strong(&sense_id, &sense, 0)) atomic_store(&sense_audio_armed, false);
            clear_enrollment(id);
        }
    }
    cJSON_Delete(root);
}

static void on_media(const uint8_t *bytes, size_t length)
{
    if (length <= HEADER) return;
    uint32_t id = read_id(bytes);
    if (!atomic_load(&autonomous) || id == 0 || id != atomic_load(&playing)) return;
    struct playback_item item = { .id = id, .generation = atomic_load(&playback_generation) };
    size_t payload_length = length - HEADER;
    if (bytes[0] == PLAY_PCM && !atomic_load(&opus_enabled) &&
        payload_length <= sizeof(item.pcm) && payload_length % sizeof(int16_t) == 0) {
        item.length = payload_length;
        memcpy(item.pcm, bytes + HEADER, payload_length);
    } else if (bytes[0] == PLAY_OPUS && atomic_load(&opus_enabled) && payload_length <= sizeof(item.packet)) {
        item.opus = true;
        item.length = payload_length;
        memcpy(item.packet, bytes + HEADER, payload_length);
    } else {
        return;
    }
    if (xQueueSend(playback_queue, &item, 0) != pdTRUE) finish_play(id, "failed", "playback buffer full");
}

static bool send_hello(void)
{
    char greeting[550];
    snprintf(greeting, sizeof(greeting),
             "{\"type\":\"hello\",\"version\":2,\"deviceId\":\"" KAIROS_DEVICE_ID "\",\"bootId\":\"%s\","
             "\"firmware\":\"" DEVICE_FW "\"," DEVICE_TRANSPORT "\"build\":\"%s\",\"clockMs\":%lu,\"resetReason\":%d,"
             "\"privacy\":true,\"audioStream\":%s,\"frameClock\":true,\"videoSocket\":false,\"videoChunks\":true,"
             "\"autonomous\":%s,\"camera\":%s,\"audio\":%s,\"display\":%s,\"opus\":%s,\"personEnrollment\":%s,\"videoStream\":%s}",
             boot_id, build_id, (unsigned long)clock_ms(), esp_reset_reason(), opus_ready ? "true" : "false",
             atomic_load(&autonomous) ? "true" : "false", device_hw_camera_ready() ? "true" : "false",
             device_hw_audio_ready() ? "true" : "false", device_hw_display_ready() ? "true" : "false",
             opus_ready ? "true" : "false", device_hw_display_ready() ? "true" : "false",
             device_hw_camera_ready() ? "true" : "false");
    return send_text(greeting);
}

#if !KAIROS_USB_SERIAL
static void wifi_session_lost(void)
{
    // A single loss can report DISCONNECTED, CLOSED, FINISH and a station event.
    // Revoke media immediately. Defer I2C and codec work to the power task.
    if (!atomic_exchange(&online, false)) return;
    atomic_fetch_add(&connection, 1);
    local_stop();
    ESP_LOGW(TAG, "gateway disconnected, standby");
}

#if KAIROS_WEBRTC
static bool rtc_media_enabled(void)
{
    return atomic_load(&signaling) && atomic_load(&online) &&
           atomic_load(&autonomous) && device_hw_display_ready();
}

static bool rtc_offer(const char *sdp, size_t length)
{
    if (!atomic_load(&signaling) || !length || length >= 8192) return false;
    cJSON *offer = cJSON_CreateObject();
    char *copy = strndup(sdp, length);
    bool ok = copy && offer && cJSON_AddStringToObject(offer, "type", "rtc.offer") &&
              cJSON_AddNumberToObject(offer, "version", 1) &&
              cJSON_AddStringToObject(offer, "deviceId", KAIROS_DEVICE_ID) &&
              cJSON_AddStringToObject(offer, "sdp", copy);
    char *json = ok ? cJSON_PrintUnformatted(offer) : NULL;
    free(copy);
    cJSON_Delete(offer);
    if (!json) return false;
    int size = strlen(json);
    bool sent = size <= 12288 && atomic_load(&signaling) &&
                esp_websocket_client_send_text(socket_client, json, size, pdMS_TO_TICKS(2000)) == size;
    cJSON_free(json);
    return sent;
}

static void rtc_closed(void)
{
    wifi_session_lost();
    // Request a new authenticated offer/answer exchange if only UDP failed.
    if (atomic_exchange(&signaling, false) && esp_websocket_client_is_connected(socket_client)) {
        const char reset[] = "{\"type\":\"rtc.reset\"}";
        esp_websocket_client_send_text(socket_client, reset, sizeof(reset) - 1, pdMS_TO_TICKS(500));
    }
}

static void rtc_opened(void)
{
    rtc_play = (device_rtc_play_t){0};
    if (!atomic_load(&signaling) || !send_hello()) rtc_closed();
}

static void rtc_control(bool video, bool binary, const uint8_t *bytes, size_t length)
{
    if (video || binary || !length || length > 2048 || !atomic_load(&signaling)) return;
    on_command(bytes, length);
}

static void rtc_opus(const uint8_t *bytes, size_t length, uint32_t timestamp)
{
    uint32_t id = atomic_load(&playing);
    uint32_t missing;
    if (!rtc_media_enabled() || !length || length > DEVICE_OPUS_MAX_PACKET ||
        !device_rtc_packet(&rtc_play, id, timestamp, &missing)) {
        rtc_late++;
        return;
    }
    rtc_lost += missing;
    rtc_rx++;
    uint8_t packet[HEADER + DEVICE_OPUS_MAX_PACKET];
    write_header(packet, PLAY_OPUS, id);
    memcpy(packet + HEADER, bytes, length);
    on_media(packet, HEADER + length);
}

static void rtc_tick(void)
{
    if (!rtc_play.expected || rtc_play.id != atomic_load(&playing)) return;
    device_rtc_tail_t tail = device_rtc_tail(&rtc_play, clock_ms());
    if (tail == RTC_WAIT) return;
    if (rtc_play.received < rtc_play.expected) rtc_lost += rtc_play.expected - rtc_play.received;
    struct playback_item item = {
        .id = rtc_play.id,
        .generation = atomic_load(&playback_generation),
        // Drain audio already queued, but never acknowledge a damaged turn as played.
        .total_samples = tail == RTC_COMPLETE ? rtc_play.expected * RTC_PCM : UINT32_MAX,
    };
    rtc_play = (device_rtc_play_t){0};
    if (xQueueSend(playback_queue, &item, 0) != pdTRUE) finish_play(item.id, "failed", "playback buffer full");
}
#endif

static void on_socket(void *arg, esp_event_base_t base, int32_t event, void *data)
{
    (void)arg;
    (void)base;
#if KAIROS_WEBRTC
    uint8_t *inbound = rtc_sdp;
    const size_t capacity = 8192;
#else
    static uint8_t inbound[2048];
    const size_t capacity = sizeof(inbound);
#endif
    static int message_kind;
    static size_t inbound_length;
    if (event == WEBSOCKET_EVENT_CONNECTED) {
#if KAIROS_WEBRTC
        if (atomic_load(&wifi_ready)) {
            atomic_store(&signaling, true);
            if (!kairos_rtc_start()) rtc_closed();
        }
#else
        if (atomic_load(&wifi_ready)) send_hello();
#endif
    } else if (event == WEBSOCKET_EVENT_DISCONNECTED || event == WEBSOCKET_EVENT_CLOSED ||
               event == WEBSOCKET_EVENT_FINISH) {
#if KAIROS_WEBRTC
        atomic_store(&signaling, false);
        kairos_rtc_stop();
#endif
        wifi_session_lost();
        inbound_length = 0;
        message_kind = 0;
    } else if (event == WEBSOCKET_EVENT_DATA && atomic_load(&wifi_ready)) {
        const esp_websocket_event_data_t *frame = data;
        if (frame->op_code >= 8) return;
        if (frame->payload_offset == 0 && (frame->op_code == 1 || frame->op_code == 2)) {
            message_kind = frame->op_code;
            inbound_length = 0;
        }
        if (!message_kind || frame->data_len < 0 ||
            (size_t)frame->data_len > capacity - inbound_length) {
            message_kind = 0;
            return;
        }
        if (frame->data_len) memcpy(inbound + inbound_length, frame->data_ptr, frame->data_len);
        inbound_length += frame->data_len;
        if (frame->fin && frame->payload_offset + frame->data_len == frame->payload_len) {
#if KAIROS_WEBRTC
            if (message_kind != 1 || inbound_length >= capacity || !atomic_load(&signaling) ||
                !kairos_rtc_answer((const char *)inbound, inbound_length)) rtc_closed();
#else
            if (message_kind == 1) on_command(inbound, inbound_length);
            if (message_kind == 2) on_media(inbound, inbound_length);
#endif
            message_kind = 0;
        }
    }
}

#endif

static void play_task(void *arg)
{
    (void)arg;
    struct playback_item item;
    unsigned started_generation = 0;
    unsigned started_connection = 0;
    unsigned written_samples = 0;
    while (true) {
#if !KAIROS_USB_SERIAL
        uint32_t waiting_since = clock_ms();
#endif
        if (xQueueReceive(playback_queue, &item, portMAX_DELAY) != pdTRUE) continue;
        if (!atomic_load(&online) || !atomic_load(&autonomous) || atomic_load(&playing) != item.id) continue;
        unsigned session = atomic_load(&connection);
        if (item.generation != atomic_load(&playback_generation)) continue;
        bool started = item.generation == started_generation && started_connection == session;
#if !KAIROS_USB_SERIAL
        if (started && item.length && clock_ms() - waiting_since > 40) atomic_fetch_add(&playback_stalls, 1);
        if (!started && item.opus && item.length) {
            // The gateway bursts up to six packets before pacing. Gather only
            // that lead, with a hard deadline for short or delayed responses.
            uint32_t first = clock_ms();
            while (device_wifi_buffering(uxQueueMessagesWaiting(playback_queue), clock_ms() - first) &&
                   item.id == atomic_load(&playing) && item.generation == atomic_load(&playback_generation)) {
                vTaskDelay(1);
            }
            if (!atomic_load(&online) || !atomic_load(&autonomous) || item.id != atomic_load(&playing) ||
                session != atomic_load(&connection) || item.generation != atomic_load(&playback_generation)) continue;
        }
#endif
        if (!item.length) {
            if (started) {
                // A final block may still be draining through TX DMA.
                vTaskDelay(pdMS_TO_TICKS(45) + 1);
                if (item.generation != atomic_load(&playback_generation) ||
                    session != atomic_load(&connection)) continue;
                if (item.total_samples && written_samples != item.total_samples) {
                    finish_play(item.id, "failed", "playback sample count mismatch");
                } else if (atomic_compare_exchange_strong(&playing, &item.id, 0)) {
                    esp_err_t stopped = device_hw_audio_stop();
                    if (stopped == ESP_OK) {
                        ESP_LOGI(TAG, "play %lu wrote %u samples", (unsigned long)item.id, written_samples);
                        report_playback(item.id, "played", item.generation, written_samples);
                    } else {
                        send_status("play.done", item.id, "failed", esp_err_to_name(stopped));
                    }
                }
            } else {
                finish_play(item.id, "failed", "empty playback");
            }
            continue;
        }
        int16_t decoded[CHUNK];
        const int16_t *pcm = item.pcm;
        size_t samples = item.length / sizeof(int16_t);
        if (item.opus) {
            if (!started) device_opus_reset_rx();
            if (device_opus_decode(item.packet, item.length, decoded) != ESP_OK) {
                finish_play(item.id, "failed", "invalid Opus audio");
                continue;
            }
            pcm = decoded;
            samples = CHUNK;
        }
        if (!started) {
            written_samples = 0;
            esp_err_t err = device_hw_audio_start();
            if (err != ESP_OK) {
                finish_play(item.id, "failed", esp_err_to_name(err));
                continue;
            }
            if (!atomic_load(&online) || atomic_load(&playing) != item.id || session != atomic_load(&connection)) {
                device_hw_audio_stop();
                continue;
            }
            atomic_store(&playback_audio_started_ms, (uint32_t)(esp_timer_get_time() / 1000));
            atomic_store(&playback_audio_id, item.id);
        }
        esp_err_t err = device_hw_audio_write(pcm, samples);
        if (err != ESP_OK) {
            finish_play(item.id, "failed", esp_err_to_name(err));
        } else {
            written_samples += samples;
            if (item.generation == atomic_load(&playback_generation)) atomic_store(&playback_samples, written_samples);
            if (!started) {
                started_generation = item.generation;
                started_connection = session;
                if (atomic_load(&playing) == item.id) {
                    char started_json[154];
                    snprintf(started_json, sizeof(started_json),
                             "{\"type\":\"play.started\",\"id\":%lu,\"generation\":%u,\"clockMs\":%lu}",
                             (unsigned long)item.id, item.generation, (unsigned long)atomic_load(&playback_audio_started_ms));
                    send_text(started_json);
                }
            }
        }
    }
}

static bool send_picture(struct sense_job job)
{
    uint8_t *jpeg = NULL;
    size_t length = 0;
    esp_err_t result = device_hw_capture_jpeg(&jpeg, &length);
    if (result != ESP_OK || !jpeg || !length || !live_sense(job)) {
        free(jpeg);
        return false;
    }
    uint8_t *packet = malloc(HEADER + length);
    if (!packet) {
        free(jpeg);
        return false;
    }
    write_header(packet, SENSE_JPEG, job.id);
    memcpy(packet + HEADER, jpeg, length);
    free(jpeg);
    bool sent = live_sense(job) && send_bytes_timeout(packet, HEADER + length, 2000);
    free(packet);
    return sent;
}

static bool video_requested(void)
{
    return device_hw_display_ready() && atomic_load(&video_streaming) && atomic_load(&online) && atomic_load(&autonomous);
}

static bool video_turn_available(void)
{
    uint32_t now = clock_ms();
    portENTER_CRITICAL(&video_lock);
    bool expired = device_video_expire(&video_window, now);
    bool available = !video_window.pending;
    portEXIT_CRITICAL(&video_lock);
    if (expired) atomic_fetch_add(&video_timeouts, 1);
    return available;
}

static bool video_current(unsigned epoch)
{
    return video_requested() && epoch == atomic_load(&video_epoch) &&
           !atomic_load(&sense_id) && !atomic_load(&enrollment_capture);
}

static bool video_slot(unsigned epoch, uint32_t stamp)
{
    return device_video_can_send(video_current(epoch), clock_ms(), stamp, atomic_load(&urgent_writers),
                                 uxQueueMessagesWaiting(uplink_queue));
}

static bool send_video_part(const uint8_t *packet, size_t count)
{
    uint32_t before = clock_ms();
    /* Drop before entering the WS transport, not by making its write timeout
     * artificially short: an actual socket write timeout aborts the session. */
    bool sent = send_bytes_timeout(packet, count, 1200);
    unsigned elapsed = clock_ms() - before;
    if (elapsed > atomic_load(&max_video_send_ms)) atomic_store(&max_video_send_ms, elapsed);
    return sent;
}

static bool send_video(unsigned epoch, uint32_t sequence, uint32_t stamp,
                       const uint8_t *jpeg, size_t length)
{
    if (!jpeg || !length || length > DEVICE_VIDEO_MAX_JPEG) return false;
    if (!atomic_load(&video_chunks)) {
        bool timed = atomic_load(&frame_clock);
        size_t header = timed ? HEADER + 4 : HEADER;
        uint8_t *packet = heap_caps_malloc(header + length, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        if (!packet) return false;
        write_header(packet, timed ? VIDEO_CLOCK_JPEG : VIDEO_JPEG, sequence);
        if (timed) device_write_u32(packet + HEADER, stamp);
        memcpy(packet + header, jpeg, length);
        bool sent = video_slot(epoch, stamp) && send_video_part(packet, header + length);
        free(packet);
        return sent;
    }
    uint8_t packet[DEVICE_VIDEO_HEADER + DEVICE_VIDEO_CHUNK];
    for (size_t offset = 0; offset < length;) {
        size_t count = device_video_pack(packet, sizeof(packet), sequence, stamp, jpeg, length, offset);
        if (!count) return false;
        offset += count - DEVICE_VIDEO_HEADER;
        /* Never send a fragment ahead of waiting audio or a mode change. */
        if (!video_slot(epoch, stamp)) {
#if KAIROS_USB_SERIAL
            vTaskDelay(1);
#else
            uint32_t blocked_at = clock_ms();
            while (device_wifi_video_wait(video_current(epoch), clock_ms(), stamp, blocked_at)) {
                vTaskDelay(1);
                if (video_slot(epoch, stamp)) break;
            }
#endif
            if (!video_slot(epoch, stamp)) {
                atomic_fetch_add(&video_preempted, 1);
                return false;
            }
        }
        bool final = offset == length;
        if (final) {
            uint32_t now = clock_ms();
            portENTER_CRITICAL(&video_lock);
            bool armed = epoch == atomic_load(&video_epoch) && device_video_arm(&video_window, sequence, now);
            portEXIT_CRITICAL(&video_lock);
            if (!armed) return false;
        }
        if (epoch != atomic_load(&video_epoch) || !send_video_part(packet, count)) {
            if (final) {
                portENTER_CRITICAL(&video_lock);
                device_video_complete(&video_window, sequence);
                portEXIT_CRITICAL(&video_lock);
            }
            return false;
        }
        if (!final) vTaskDelay(1);
    }
    return true;
}

static void video_stream_task(void *arg)
{
    (void)arg;
    uint32_t frame_seq = 0;
    while (true) {
        unsigned epoch = atomic_load(&video_epoch);
        if (!video_requested()) {
            ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(250));
            continue;
        }
        if (!video_turn_available() || !device_hw_camera_ready() ||
            atomic_load(&sense_id) || atomic_load(&enrollment_capture) ||
            atomic_load(&urgent_writers) || uxQueueMessagesWaiting(uplink_queue)) {
            vTaskDelay(pdMS_TO_TICKS(50));
            continue;
        }
        uint32_t started = clock_ms();
        unsigned fps = atomic_load(&video_fps);
        unsigned quality = atomic_load(&video_quality);
        uint8_t *jpeg = NULL;
        size_t length = 0;
        uint32_t stamp = 0;
        bool delivered = false;
        esp_err_t result = device_hw_capture_frame((int)quality, &jpeg, &length, &stamp);
        static uint32_t diagnostic_ms;
        if (started - diagnostic_ms > 4000) {
            diagnostic_ms = started;
            ESP_LOGI(TAG, "camera ret=%d bytes=%u acquire=%lu ms age=%lu ms seq=%lu internal=%u",
                     result, (unsigned)length, (unsigned long)(clock_ms() - started),
                     (unsigned long)(stamp ? clock_ms() - stamp : 0), (unsigned long)frame_seq,
                     (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT));
        }
        if (result == ESP_OK && jpeg && length) {
            frame_seq = device_video_next_sequence(frame_seq);
            delivered = send_video(epoch, frame_seq, stamp, jpeg, length);
        }
        free(jpeg);
        if (!video_requested() && !atomic_load(&sense_id) && device_hw_camera_active()) device_hw_camera_sleep();
        if (delivered) atomic_fetch_add(&jpeg_sent, 1);
        else atomic_fetch_add(&jpeg_dropped, 1);
        unsigned period = device_frame_interval_ms(fps, (unsigned)length);
        unsigned elapsed = clock_ms() - started;
        vTaskDelay(pdMS_TO_TICKS(period > elapsed + 10 ? period - elapsed : 10));
    }
}

static void sense_task(void *arg)
{
    (void)arg;
    struct sense_job job;
    while (true) {
        if (xQueueReceive(sense_queue, &job, portMAX_DELAY) != pdTRUE || !live_sense(job)) continue;
        atomic_store(&sense_audio_error, 0);
        atomic_store(&sense_samples, device_hw_audio_ready() ? job.seconds * RATE : 0);
        atomic_store(&sense_audio_armed, job.seconds && device_hw_audio_ready());
        TickType_t start = xTaskGetTickCount();
        unsigned good = 0;
        if (device_hw_camera_ready()) {
            for (unsigned i = 0; i < job.frames && live_sense(job); ++i) {
                TickType_t due = start + pdMS_TO_TICKS(i * 1000 * (job.seconds ? job.seconds : 1) / job.frames);
                TickType_t now = xTaskGetTickCount();
                if ((int32_t)(due - now) > 0) vTaskDelay(due - now);
                if (!live_sense(job)) break;
                good += send_picture(job);
            }
        }
        TickType_t maximum = start + pdMS_TO_TICKS((job.seconds + 2) * 1000);
        while (live_sense(job) && atomic_load(&sense_samples) && (int32_t)(maximum - xTaskGetTickCount()) > 0) {
            vTaskDelay(pdMS_TO_TICKS(20));
        }
        if (live_sense(job)) {
            bool audio = job.seconds && device_hw_audio_ready() &&
                         !atomic_load(&sense_audio_error) && !atomic_load(&sense_samples);
            atomic_store(&sense_audio_armed, false);
            atomic_store(&sense_samples, 0);
            atomic_store(&sense_id, 0);
            ESP_LOGI(TAG, "sense %lu: %u/%u frames, audio=%s", (unsigned long)job.id, good, job.frames,
                     audio ? "ok" : "failed");
            if (good == job.frames && (!job.seconds || audio)) send_status("sense.done", job.id, "ok", NULL);
            else send_status("sense.done", job.id, good || audio ? "partial" : "failed",
                             audio ? "camera capture incomplete" : good ? "audio capture incomplete" : "no camera frames or audio");
            clear_enrollment(job.id);
        }
        if (!video_requested() && device_hw_camera_active()) device_hw_camera_sleep();
    }
}

/* The AFE reader owns local interruption. Encoder backpressure, TLS stalls,
 * captures and the cloud cannot keep the speaker on. */
struct uplink_block {
    unsigned epoch;
    uint32_t at_ms;
    uint32_t sample_seq;
    uint32_t speech;
    uint32_t interrupted;
    unsigned generation;
    unsigned written;
    unsigned samples;
    bool start, end;
    int16_t pcm[DEVICE_HW_AUDIO_MAX_SAMPLES];
};

static void uplink_task(void *arg)
{
    (void)arg;
    struct uplink_block block;
    struct speech_encoder encoder = {0};
    int16_t previous[PREROLL];
    size_t used = 0;
    unsigned epoch = UINT32_MAX;
    unsigned socket_epoch = UINT32_MAX;
    uint32_t queued = 0;
    while (true) {
        if (xQueueReceive(uplink_queue, &block, portMAX_DELAY) != pdTRUE) continue;
        if (epoch != atomic_load(&capture_epoch)) {
            epoch = atomic_load(&capture_epoch);
            used = 0;
            encoder.used = 0;
            if (queued && atomic_load(&online) && socket_epoch == atomic_load(&connection)) {
                send_status("speech.cancel", queued, "failed", "capture reset");
            }
            if (socket_epoch != atomic_load(&connection)) {
                socket_epoch = atomic_load(&connection);
                encoder.stream_seq = 0;
            }
            queued = 0;
            if (opus_ready) device_opus_reset_tx();
        }
        if (block.epoch != epoch || !atomic_load(&online) || !atomic_load(&autonomous)) continue;
        const bool continuous = atomic_load(&stream_audio);
        bool sent = true;
        if (block.start) {
            char json[280];
            snprintf(json, sizeof(json),
                     "{\"type\":\"speech.start\",\"id\":%lu,\"clockMs\":%lu,\"sampleSeq\":%lu,"
                     "\"streamSeq\":%lu,\"preRoll\":%u,\"playbackId\":%lu,\"playbackGeneration\":%u}",
                     (unsigned long)block.speech, (unsigned long)block.at_ms, (unsigned long)block.sample_seq,
                     (unsigned long)encoder.stream_seq, (unsigned)used, (unsigned long)block.interrupted, block.generation);
            sent = send_text(json);
            if (block.interrupted) report_playback(block.interrupted, "interrupted", block.generation, block.written);
            queued = block.speech;
            if (!continuous) {
                encoder.used = 0;
                if (atomic_load(&opus_enabled)) device_opus_reset_tx();
                for (size_t i = 0; sent && i < used; i += DEVICE_HW_AUDIO_MAX_SAMPLES) {
                    size_t n = used - i;
                    if (n > DEVICE_HW_AUDIO_MAX_SAMPLES) n = DEVICE_HW_AUDIO_MAX_SAMPLES;
                    sent = block.epoch == atomic_load(&capture_epoch) &&
                           send_speech(&encoder, queued, previous + i, n);
                }
            }
            used = 0;
        }
        if (block.epoch != atomic_load(&capture_epoch) || !atomic_load(&autonomous)) continue;
        if (continuous || (block.speech && queued == block.speech)) {
            sent = sent && send_speech(&encoder, continuous ? 0 : block.speech, block.pcm, block.samples);
        }
        if (!block.speech) {
            size_t drop = used + block.samples > PREROLL ? used + block.samples - PREROLL : 0;
            if (!continuous && drop) memmove(previous, previous + drop, (used - drop) * sizeof(int16_t));
            used -= drop;
            if (!continuous) memcpy(previous + used, block.pcm, block.samples * sizeof(int16_t));
            used += block.samples;
        }
        if (block.end && !continuous && sent && encoder.used) {
            int16_t padding[CHUNK] = {0};
            sent = send_speech(&encoder, queued, padding, CHUNK - encoder.used);
        }
        if (!sent || (block.end && queued)) {
            if (queued) {
                char json[180];
                snprintf(json, sizeof(json),
                         "{\"type\":\"speech.end\",\"id\":%lu,\"status\":\"%s\","
                         "\"clockMs\":%lu,\"sampleSeq\":%lu,\"streamSeq\":%lu}",
                         (unsigned long)queued, sent ? "ok" : "failed", (unsigned long)block.at_ms,
                         (unsigned long)(block.sample_seq + block.samples), (unsigned long)encoder.stream_seq);
                send_text(json);
            }
            queued = 0;
        }
    }
}

static void capture_task(void *arg)
{
    (void)arg;
    struct uplink_block block = {0};
    size_t quiet_samples = 0, turn_samples = 0;
    uint32_t sample_seq = 0;
    uint32_t last_diagnostic = 0, last_playback = 0, last_play_at = 0;
    device_voice_gate_t gate = {0};
    bool previous_active = false;
    while (true) {
        uint32_t current_sense = atomic_load(&sense_id);
        bool sensing = current_sense && atomic_load(&sense_audio_armed) && atomic_load(&sense_samples);
        bool registering = current_enrollment().id || atomic_load(&enrollment_capture);
        bool active = atomic_load(&autonomous) && !registering;
        bool capture = device_hw_display_ready() && atomic_load(&online) && atomic_load(&autonomous) &&
                       device_hw_audio_ready() && (sensing || active);
        if (previous_active && !active) atomic_fetch_add(&capture_epoch, 1);
        previous_active = active;
        device_hw_audio_capture(capture);
        if (!capture) {
            gate = (device_voice_gate_t){0};
            device_hw_audio_duck(false);
            vTaskDelay(pdMS_TO_TICKS(20));
            continue;
        }
        block.epoch = atomic_load(&capture_epoch);
        size_t samples = 0;
        bool voiced = false;
        esp_err_t result = device_hw_audio_read(block.pcm, DEVICE_HW_AUDIO_MAX_SAMPLES, &samples, &voiced);
        if (result != ESP_OK || !samples) {
            if (result != ESP_ERR_TIMEOUT && sensing) atomic_store(&sense_audio_error, 1);
            vTaskDelay(pdMS_TO_TICKS(10));
            continue;
        }
        block.at_ms = clock_ms();
        block.samples = samples;
        block.sample_seq = sample_seq;
        sample_seq += samples;
        if (block.epoch != atomic_load(&capture_epoch) || !atomic_load(&online)) continue;
        if (active && atomic_load(&autonomous) && !current_enrollment().id && !atomic_load(&enrollment_capture)) {
            uint32_t speech = atomic_load(&speaking);
            uint32_t play = atomic_load(&playing);
            unsigned floor_rms = speech ? SPEECH_CONTINUATION_RMS : play ? PLAYBACK_NEAR_END_RMS : IDLE_NEAR_END_RMS;
            uint32_t mean_square = voiced ? speech_mean_square(block.pcm, samples) : 0;
            voiced = voiced && mean_square >= floor_rms * floor_rms;
            bool continuous = atomic_load(&stream_audio);
            if (play) {
                last_play_at = block.at_ms;
                last_playback = play;
            }
            if (last_playback && block.at_ms - last_play_at > 200) last_playback = 0;
            if (!speech && last_playback) {
                unsigned mic, reference, similarity;
                device_hw_acoustic_levels(&mic, &reference, &similarity);
                unsigned residual = (unsigned)sqrtf((float)mean_square);
                bool local = device_voice_local_interrupt(continuous, residual, mic, reference, similarity);
                if (block.at_ms - last_diagnostic >= 1000) {
                    last_diagnostic = block.at_ms;
                    ESP_LOGI(TAG, "aec play=%lu mic=%u ref=%u corr=%u residual=%u near=%d stream=%d",
                             (unsigned long)last_playback, mic, reference, similarity, residual, local, continuous);
                }
                voiced = voiced && local;
            }
            bool confirmed = device_voice_gate_update(&gate, play, voiced && !speech,
                                                      samples, mean_square, RATE * PLAYBACK_VOICE_MS / 1000);
            device_hw_audio_duck(device_voice_should_duck(&gate, play, speech));
            block.start = confirmed;
            block.interrupted = 0;
            block.generation = atomic_load(&playback_generation);
            if (confirmed) {
                speech = (esp_random() & 0x7fffffffU) | 0x80000000U;
                atomic_store(&speaking, speech);
                if (!atomic_load(&autonomous) || block.epoch != atomic_load(&capture_epoch)) {
                    atomic_store(&speaking, 0);
                    continue;
                }
                turn_samples = quiet_samples = 0;
                if (play && atomic_compare_exchange_strong(&playing, &play, 0)) {
                    block.interrupted = play;
                    block.written = atomic_load(&playback_samples);
                    device_hw_audio_stop();
                    log_playback_voice(play, "interrupted by speech", &gate);
                }
                gate = (device_voice_gate_t){0};
            }
            block.speech = speech;
            block.end = false;
            if (speech) {
                turn_samples += samples;
                quiet_samples = voiced ? 0 : quiet_samples + samples;
                if (quiet_samples >= RATE * 2 / 5 || turn_samples >= RATE * 25) {
                    block.end = atomic_compare_exchange_strong(&speaking, &speech, 0);
                }
            }
            if (xQueueSend(uplink_queue, &block, 0) != pdTRUE) {
                atomic_fetch_add(&capture_epoch, 1);
                atomic_store(&speaking, 0);
                xQueueReset(uplink_queue);
                atomic_fetch_add(&uplink_overruns, 1);
                ESP_LOGW(TAG, "audio uplink overrun at sample=%lu", (unsigned long)sample_seq);
                if (block.interrupted) report_playback(block.interrupted, "interrupted", block.generation, block.written);
            }
        }
        if (sensing && atomic_load(&sense_id) == current_sense) {
            unsigned remaining = atomic_load(&sense_samples);
            unsigned count = remaining < samples ? remaining : samples;
            if (count && !send_pcm(SENSE_PCM, current_sense, block.pcm, count)) atomic_store(&sense_audio_error, 1);
            if (count && current_sense == atomic_load(&sense_id)) {
                atomic_compare_exchange_strong(&sense_samples, &remaining, remaining - count);
            }
        }
    }
}

/* This path must not enter websocket, I2C, codec or display code. */
static void local_stop(void)
{
    atomic_store(&stopping, true);
    atomic_store(&autonomous, false);
    device_hw_set_privacy(true);
#if KAIROS_WEBRTC
    kairos_rtc_clear_media();
#endif
    atomic_store(&video_streaming, false);
    reset_video();
    atomic_fetch_add(&capture_epoch, 1);
    atomic_store(&stopped_session, atomic_load(&connection));
    atomic_store(&stopped_play, atomic_exchange(&playing, 0));
    atomic_store(&stopped_samples, atomic_load(&playback_samples));
    atomic_store(&stopped_generation, atomic_fetch_add(&playback_generation, 1));
    atomic_store(&stopped_speech, atomic_exchange(&speaking, 0));
    atomic_store(&stopped_sense, atomic_exchange(&sense_id, 0));
    atomic_store(&sense_audio_armed, false);
    clear_enrollment(0);
    xQueueReset(playback_queue);
    xQueueReset(uplink_queue);
    xQueueReset(sense_queue);
    xTaskNotifyGive(power_task_handle);
    xTaskNotifyGive(mode_task_handle);
    xTaskNotifyGive(video_task_handle);
}

static void power_task(void *arg)
{
    (void)arg;
    while (true) {
        ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
        while (atomic_load(&stopping)) {
            if (device_hw_power_down() == ESP_OK) {
                atomic_store(&stopping, false);
                ESP_LOGI(TAG, "GPIO0 OFF capture=0 camera=0 amp=0 at=%lu", (unsigned long)clock_ms());
                break;
            }
            vTaskDelay(pdMS_TO_TICKS(50));
        }
    }
}

static void mode_task(void *arg)
{
    (void)arg;
    while (true) {
        ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
        uint32_t play = atomic_exchange(&stopped_play, 0);
        unsigned written = atomic_load(&stopped_samples);
        unsigned generation = atomic_load(&stopped_generation);
        uint32_t speech = atomic_exchange(&stopped_speech, 0);
        uint32_t sense = atomic_exchange(&stopped_sense, 0);
        unsigned session = atomic_load(&stopped_session);
        if (!atomic_load(&online)) continue;
        if (atomic_load(&autonomous) && current_enrollment().id) {
            confirm_enrollment();
        }
        while (atomic_load(&online)) {
            bool enabled = atomic_load(&autonomous);
            if (send_text(enabled ? "{\"type\":\"state\",\"autonomous\":true}"
                                  : "{\"type\":\"state\",\"autonomous\":false}")) break;
            vTaskDelay(pdMS_TO_TICKS(200));
        }
        if (session != atomic_load(&connection) || !atomic_load(&online)) continue;
        if (play) report_playback(play, "interrupted", generation, written);
        if (speech) send_status("speech.cancel", speech, "failed", "disabled locally");
        if (sense) send_status("sense.done", sense, "failed", "cancelled locally");
    }
}

static void start_local_capture(void)
{
    if (!device_hw_display_ready() || !atomic_load(&online)) return;
#if KAIROS_USB_SERIAL
    if (!device_usb_alive()) return;
#endif
    device_hw_set_privacy(false);
    atomic_fetch_add(&capture_epoch, 1);
    atomic_store(&autonomous, true);
    xTaskNotifyGive(mode_task_handle);
}

static void button_task(void *arg)
{
    (void)arg;
    device_button_t button = {0};
    while (true) {
        bool pressed = gpio_get_level(GPIO_NUM_0) == 0;
        device_button_event_t event = device_button_update(&button, pressed, clock_ms(), atomic_load(&autonomous));
        bool available = device_hw_display_ready() && atomic_load(&online);
#if KAIROS_USB_SERIAL
        available = available && device_usb_alive();
#endif
        if (event == BUTTON_STOP || (atomic_load(&autonomous) && !available)) {
            local_stop();
        } else if (event == BUTTON_PORTAL) {
            if (atomic_load(&autonomous)) local_stop();
#if !KAIROS_USB_SERIAL
            device_wifi_start_portal();
#endif
        } else if (event == BUTTON_START && !atomic_load(&stopping)) {
#if !KAIROS_USB_SERIAL
            if (device_wifi_portal_active()) device_wifi_stop_portal();
            else
#endif
                start_local_capture();
        }
        vTaskDelay(1);
    }
}

static void ui_task(void *arg)
{
    (void)arg;
    char visible[64] = "";
    uint32_t last_diagnostic = clock_ms();
    while (true) {
        char state[sizeof(visible)];
        struct enrollment_prompt prompt = current_enrollment();
        uint32_t now_ms = esp_timer_get_time() / 1000;
        if (prompt.id && (int32_t)(prompt.expires_ms - now_ms) <= 0) {
            clear_enrollment(prompt.id);
            send_status("enroll.confirm", prompt.id, "timeout", "enrollment confirmation expired");
            prompt = (struct enrollment_prompt){0};
        }
        const char *activity = atomic_load(&stopping) ? "STOPPING" :
                               !atomic_load(&autonomous) ? "MIC CAM OFF" :
                               !atomic_load(&online) ? "OFFLINE" :
                               device_hw_camera_active() ? "MIC / CAMERA" : "MIC ON";
#if !KAIROS_USB_SERIAL
        if (device_wifi_portal_active()) {
            snprintf(state, sizeof(state), "WIFI SETUP\nKAIROS-SETUP\n192.168.4.1");
        } else
#endif
        if (prompt.id) {
            snprintf(state, sizeof(state), "KAIROS\n%s ENROLLMENT\nPRESS BOOT", prompt.modality == ENROLLMENT_VOICE ? "VOICE" : "FACE");
        } else if (!atomic_load(&autonomous)) {
            snprintf(state, sizeof(state), "KAIROS\n%s\n%s", activity,
                     atomic_load(&online) ? "STANDBY" : "OFFLINE");
        } else if (atomic_load(&enrollment_capture)) {
            snprintf(state, sizeof(state), "KAIROS\nENROLLING\nBOOT: CANCEL");
        } else {
            bool is_playing = atomic_load(&playing);
            bool is_speaking = atomic_load(&speaking);
            char custom[sizeof(custom_display_status)] = "";
            if (is_playing || is_speaking) {
                set_custom_display_status("", 0);
            } else {
                portENTER_CRITICAL(&display_status_lock);
                if (custom_display_status[0] && (int32_t)(custom_display_until_ms - now_ms) > 0) {
                    strcpy(custom, custom_display_status);
                } else {
                    custom_display_status[0] = '\0';
                    custom_display_until_ms = 0;
                }
                portEXIT_CRITICAL(&display_status_lock);
            }
            const char *line3 = is_playing ? "PLAYING" : is_speaking ? "LISTENING" :
                                custom[0] ? custom : atomic_load(&online) ? "ONLINE" : "OFFLINE";
            snprintf(state, sizeof(state), "KAIROS\n%s\n%s", activity, line3);
        }
        if (device_hw_display_ready() && strcmp(visible, state)) {
            if (device_hw_display(state) == ESP_OK) strcpy(visible, state);
        }
        if (prompt.id && !prompt.shown && !strcmp(visible, state)) {
            portENTER_CRITICAL(&enrollment_lock);
            if (enrollment.id == prompt.id) enrollment.shown = true;
            portEXIT_CRITICAL(&enrollment_lock);
        }
        device_hw_poll_controls();
        /* Read PSRAM stack watermarks outside the audio, button and WS tasks.
         * All handles refer to permanent tasks created before this one. */
        if (now_ms - last_diagnostic >= 15000) {
            last_diagnostic = now_ms;
            ESP_LOGI(TAG, "runtime online=%d on=%d internal=%u dma=%u stack button=%u power=%u "
                     "capture=%u uplink=%u play=%u video=%u errors queue=%u encode=%u send=%u ackTimeout=%u",
                     atomic_load(&online), atomic_load(&autonomous),
                     (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT),
                     (unsigned)heap_caps_get_largest_free_block(MALLOC_CAP_DMA),
                     (unsigned)uxTaskGetStackHighWaterMark(button_task_handle),
                     (unsigned)uxTaskGetStackHighWaterMark(power_task_handle),
                     (unsigned)uxTaskGetStackHighWaterMark(capture_task_handle),
                     (unsigned)uxTaskGetStackHighWaterMark(uplink_task_handle),
                     (unsigned)uxTaskGetStackHighWaterMark(play_task_handle),
                     (unsigned)uxTaskGetStackHighWaterMark(video_task_handle),
                     atomic_load(&uplink_overruns), atomic_load(&audio_encode_errors),
                     atomic_load(&audio_send_errors), atomic_load(&video_timeouts));
        }
        vTaskDelay(pdMS_TO_TICKS(20));
    }
}

#if KAIROS_USB_SERIAL
static bool usb_media_enabled(void)
{
    return device_hw_display_ready() && atomic_load(&online) && atomic_load(&autonomous);
}

static void on_usb_disconnected(void)
{
    atomic_store(&online, false);
    atomic_fetch_add(&connection, 1);
    local_stop();
    ESP_LOGW(TAG, "USB peer disconnected, standby");
}
#else
static void on_wifi_connected(void)
{
    atomic_store(&wifi_ready, true);
    ESP_LOGI(TAG, "wifi ready, internal free=%zu largest=%zu",
             heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT),
             heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT));
    if (!esp_websocket_client_is_connected(socket_client)) {
        esp_err_t result = esp_websocket_client_start(socket_client);
        if (result != ESP_OK && result != ESP_ERR_INVALID_STATE) {
            ESP_LOGW(TAG, "gateway start: %s", esp_err_to_name(result));
        }
    }
}

static void on_wifi_disconnected(void)
{
    atomic_store(&wifi_ready, false);
#if KAIROS_WEBRTC
    atomic_store(&signaling, false);
    kairos_rtc_stop();
#endif
    wifi_session_lost();
    // Stop even during reconnect backoff before the next GOT_IP starts a new task.
    if (socket_client) {
        esp_websocket_client_stop(socket_client);
    }
}

#endif

esp_err_t device_session_start(void)
{
    opus_ready = device_opus_init() == ESP_OK;
    esp_app_get_elf_sha256(build_id, sizeof(build_id));
    ESP_LOGI(TAG, DEVICE_FW " build=%s reset=%d QVGA display=%d", build_id, esp_reset_reason(),
             device_hw_display_ready());
    snprintf(boot_id, sizeof(boot_id), "%08lx%08lx", (unsigned long)esp_random(), (unsigned long)esp_random());
    gpio_config_t button = {
        .pin_bit_mask = 1ULL << GPIO_NUM_0, .mode = GPIO_MODE_INPUT, .pull_up_en = GPIO_PULLUP_ENABLE,
    };
    ESP_ERROR_CHECK(gpio_config(&button));
    const uint32_t external = MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT;
    playback_queue = xQueueCreateWithCaps(36, sizeof(struct playback_item), external);
    sense_queue = xQueueCreate(1, sizeof(struct sense_job));
    uplink_queue = xQueueCreateWithCaps(16, sizeof(struct uplink_block), external);
    if (!playback_queue || !sense_queue || !uplink_queue) return ESP_ERR_NO_MEM;

#if !KAIROS_USB_SERIAL
    if (strncmp(KAIROS_WIFI_URL, "wss://", 6) != 0) return ESP_ERR_INVALID_ARG;
#if KAIROS_WEBRTC
    if (!opus_ready) return ESP_FAIL;
    rtc_sdp = heap_caps_malloc(8192, external);
    if (!rtc_sdp) return ESP_ERR_NO_MEM;
    ESP_ERROR_CHECK(kairos_rtc_init((kairos_rtc_callbacks_t){
        .offer = rtc_offer, .opened = rtc_opened, .closed = rtc_closed, .media_enabled = rtc_media_enabled,
        .opus = rtc_opus, .data = rtc_control, .tick = rtc_tick,
    }));
#endif
    const esp_websocket_client_config_t config = {
        .uri = KAIROS_WIFI_URL,
        .headers = "Authorization: Bearer " KAIROS_DEVICE_GATEWAY_TOKEN "\r\n",
        .cert_pem = KAIROS_DEVICE_GATEWAY_CERT,
        .network_timeout_ms = 5000, .reconnect_timeout_ms = 1500, .enable_close_reconnect = true,
        .ping_interval_sec = 3, .pingpong_timeout_sec = 5, .task_stack = 8192, .buffer_size = 2048,
    };
    socket_client = esp_websocket_client_init(&config);
    if (!socket_client) return ESP_FAIL;
    ESP_ERROR_CHECK(esp_websocket_register_events(socket_client, WEBSOCKET_EVENT_ANY, on_socket, NULL));
#endif
    if (xTaskCreateWithCaps(play_task, "kairos-play", 49152, NULL, 7, &play_task_handle, external) != pdPASS ||
        xTaskCreateWithCaps(capture_task, "kairos-capture", 32768, NULL, 7, &capture_task_handle, external) != pdPASS ||
        xTaskCreateWithCaps(uplink_task, "kairos-uplink", 65536, NULL, 7, &uplink_task_handle, external) != pdPASS ||
        xTaskCreateWithCaps(sense_task, "kairos-sense", 16384, NULL, 5, NULL, external) != pdPASS ||
        xTaskCreateWithCaps(video_stream_task, "kairos-video", 24576, NULL, 2, &video_task_handle, external) != pdPASS ||
        xTaskCreateWithCaps(power_task, "kairos-cut", 8192, NULL, 13, &power_task_handle, external) != pdPASS ||
        xTaskCreateWithCaps(mode_task, "kairos-mode", 16384, NULL, 5, &mode_task_handle, external) != pdPASS ||
        xTaskCreatePinnedToCore(button_task, "kairos-button", 3072, NULL, 17, &button_task_handle, 1) != pdPASS ||
        xTaskCreateWithCaps(ui_task, "kairos-ui", 8192, NULL, 3, NULL, external) != pdPASS) return ESP_ERR_NO_MEM;

#if KAIROS_USB_SERIAL
    return device_usb_start((device_usb_callbacks_t){
        .hello = send_hello, .disconnected = on_usb_disconnected,
        .command = on_command, .media = on_media, .media_enabled = usb_media_enabled,
    });
#else
    return device_wifi_start(on_wifi_connected, on_wifi_disconnected);
#endif
}

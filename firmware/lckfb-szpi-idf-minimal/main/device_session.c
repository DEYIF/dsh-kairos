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
#include "device_opus.h"
#include "device_voice_gate.h"
#include "driver/gpio.h"
#include "esp_event.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "esp_websocket_client.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/queue.h"
#include "freertos/task.h"
#include "kairos_secrets.h"

#define RATE 16000
#define CHUNK 320
#define HEADER 5
#define PREROLL (RATE / 4)
#define PLAYBACK_NEAR_END_RMS 650
#define IDLE_NEAR_END_RMS 180
#define SPEECH_CONTINUATION_RMS 60
#define PLAYBACK_VOICE_MS 260
#define PLAYBACK_AEC_WARMUP_MS 500
#define MAX_SENSE_SECONDS 8
#define MAX_SENSE_FRAMES 6
#define ENROLLMENT_PROMPT_MS 26000
#define ENROLLMENT_VOICE_SECONDS 4

static const char *TAG = "kairos-session";
static esp_websocket_client_handle_t socket_client;
static char boot_id[17];
static atomic_bool autonomous;
static atomic_bool online;
static atomic_bool opus_enabled;
static bool opus_ready;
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

enum media_type { PLAY_PCM = 1, SENSE_PCM, SENSE_JPEG, SPEECH_PCM, PLAY_OPUS, SPEECH_OPUS };

struct playback_item {
    uint32_t id;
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
    return esp_websocket_client_is_connected(socket_client) &&
           esp_websocket_client_send_text(socket_client, json, length, pdMS_TO_TICKS(150)) == length;
}

static bool send_bytes(const uint8_t *bytes, size_t length)
{
    return atomic_load(&online) &&
           esp_websocket_client_send_bin(socket_client, (const char *)bytes, length, pdMS_TO_TICKS(150)) == (int)length;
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
            write_header(packet, SPEECH_OPUS, id);
            esp_err_t err = device_opus_encode(encoder->samples, packet + HEADER, sizeof(packet) - HEADER, &length);
            encoder->used = 0;
            if (err != ESP_OK || !send_bytes(packet, HEADER + length)) return false;
        }
    }
    return true;
}

static bool live_sense(struct sense_job job)
{
    return atomic_load(&online) && atomic_load(&connection) == job.connection &&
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

static void finish_play(uint32_t id, const char *status, const char *error)
{
    if (!atomic_compare_exchange_strong(&playing, &id, 0)) return;
    device_hw_audio_stop();
    ESP_LOGI(TAG, "play %lu %s", (unsigned long)id, status);
    send_status("play.done", id, status, error);
}

static void request_enrollment(uint32_t id, const char *modality)
{
    bool voice = modality && strcmp(modality, "voice") == 0;
    bool face = modality && strcmp(modality, "face") == 0;
    if ((!voice && !face) || !device_hw_display_ready() ||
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
        atomic_store(&online, true);
        char status[70];
        snprintf(status, sizeof(status), "{\"type\":\"state\",\"autonomous\":%s}",
                 atomic_load(&autonomous) ? "true" : "false");
        send_text(status);
        ESP_LOGI(TAG, "gateway ready");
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
            if (current_enrollment().id || !atomic_compare_exchange_strong(&sense_id, &idle, id)) {
                send_status("sense.done", id, "failed", "sensor busy");
            } else if (xQueueSend(sense_queue, &job, 0) != pdTRUE) {
                atomic_store(&sense_id, 0);
                send_status("sense.done", id, "failed", "sensor queue full");
            }
        } else if (strcmp(type, "play") == 0) {
            uint32_t previous = atomic_load(&playing);
            if (!device_hw_audio_ready()) send_status("play.done", id, "failed", "speaker unavailable");
            else if (previous != 0 || current_enrollment().id || atomic_load(&enrollment_capture)) {
                send_status("play.done", id, "failed", "speaker busy");
            }
            else {
                xQueueReset(playback_queue);
                atomic_store(&playback_audio_id, 0);
                atomic_store(&playing, id);
            }
        } else if (strcmp(type, "play.end") == 0 && atomic_load(&playing) == id) {
            const cJSON *samples = cJSON_GetObjectItemCaseSensitive(root, "samples");
            struct playback_item item = {
                .id = id,
                .total_samples = cJSON_IsNumber(samples) && samples->valueint > 0 ? samples->valueint : 0,
            };
            if (xQueueSend(playback_queue, &item, 0) != pdTRUE) finish_play(id, "failed", "playback buffer full");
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
    if (id == 0 || id != atomic_load(&playing)) return;
    struct playback_item item = { .id = id };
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

static void on_socket(void *arg, esp_event_base_t base, int32_t event, void *data)
{
    (void)arg;
    (void)base;
    static uint8_t inbound[2048];
    static int message_kind;
    static size_t inbound_length;
    if (event == WEBSOCKET_EVENT_CONNECTED) {
        char greeting[255];
        snprintf(greeting, sizeof(greeting),
                 "{\"type\":\"hello\",\"version\":2,\"deviceId\":\"lckfb-szpi\",\"bootId\":\"%s\","
                 "\"autonomous\":%s,\"camera\":%s,\"audio\":%s,\"display\":%s,\"opus\":%s,\"personEnrollment\":%s}", boot_id,
                 atomic_load(&autonomous) ? "true" : "false", device_hw_camera_ready() ? "true" : "false",
                 device_hw_audio_ready() ? "true" : "false", device_hw_display_ready() ? "true" : "false",
                 opus_ready ? "true" : "false", device_hw_display_ready() ? "true" : "false");
        send_text(greeting);
    } else if (event == WEBSOCKET_EVENT_DISCONNECTED || event == WEBSOCKET_EVENT_CLOSED) {
        atomic_store(&online, false);
        atomic_fetch_add(&connection, 1);
        atomic_store(&playing, 0);
        device_hw_audio_stop();
        atomic_store(&sense_id, 0);
        atomic_store(&speaking, 0);
        atomic_store(&sense_audio_armed, false);
        clear_enrollment(0);
        inbound_length = 0;
        message_kind = 0;
        ESP_LOGW(TAG, "gateway disconnected");
    } else if (event == WEBSOCKET_EVENT_DATA) {
        const esp_websocket_event_data_t *frame = data;
        if (frame->op_code >= 8) return;
        if (frame->payload_offset == 0 && (frame->op_code == 1 || frame->op_code == 2)) {
            message_kind = frame->op_code;
            inbound_length = 0;
        }
        if (!message_kind || frame->data_len < 0 ||
            (size_t)frame->data_len > sizeof(inbound) - inbound_length) {
            message_kind = 0;
            return;
        }
        if (frame->data_len) memcpy(inbound + inbound_length, frame->data_ptr, frame->data_len);
        inbound_length += frame->data_len;
        if (frame->fin && frame->payload_offset + frame->data_len == frame->payload_len) {
            if (message_kind == 1) on_command(inbound, inbound_length);
            if (message_kind == 2) on_media(inbound, inbound_length);
            message_kind = 0;
        }
    }
}

static void play_task(void *arg)
{
    (void)arg;
    struct playback_item item;
    uint32_t started_id = 0;
    unsigned started_connection = 0;
    unsigned written_samples = 0;
    while (true) {
        if (xQueueReceive(playback_queue, &item, portMAX_DELAY) != pdTRUE) continue;
        if (!atomic_load(&online) || atomic_load(&playing) != item.id) continue;
        unsigned session = atomic_load(&connection);
        bool started = item.id == started_id && started_connection == session;
        if (!item.length) {
            if (started) {
                // A final block may still be draining through TX DMA.
                vTaskDelay(pdMS_TO_TICKS(45));
                if (item.total_samples && written_samples != item.total_samples) {
                    finish_play(item.id, "failed", "playback sample count mismatch");
                } else if (atomic_compare_exchange_strong(&playing, &item.id, 0)) {
                    char receipt[146];
                    esp_err_t stopped = device_hw_audio_stop();
                    if (stopped == ESP_OK) {
                        ESP_LOGI(TAG, "play %lu wrote %u samples", (unsigned long)item.id, written_samples);
                        snprintf(receipt, sizeof(receipt),
                                 "{\"type\":\"play.done\",\"id\":%lu,\"status\":\"played\",\"samples\":%u}",
                                 (unsigned long)item.id, written_samples);
                        send_text(receipt);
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
            if (!started) {
                started_id = item.id;
                started_connection = session;
                if (atomic_load(&playing) == item.id) send_status("play.started", item.id, NULL, NULL);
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
    bool sent = send_bytes(packet, HEADER + length);
    free(packet);
    return sent;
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
    }
}

static void capture_task(void *arg)
{
    (void)arg;
    int16_t pcm[DEVICE_HW_AUDIO_MAX_SAMPLES];
    int16_t previous[PREROLL];
    struct speech_encoder encoder = {0};
    size_t previous_samples = 0;
    size_t quiet_samples = 0;
    size_t turn_samples = 0;
    device_voice_gate_t voice_gate = {0};
    uint32_t rejected_playback = 0;
    bool previous_active = false;
    while (true) {
        uint32_t current_sense = atomic_load(&sense_id);
        bool sensing = current_sense != 0 && atomic_load(&sense_audio_armed) && atomic_load(&sense_samples) > 0;
        uint32_t capture_play = atomic_load(&playing);
        bool registering = current_enrollment().id || atomic_load(&enrollment_capture);
        bool active = !registering && (atomic_load(&autonomous) || capture_play || atomic_load(&speaking));
        bool capture = atomic_load(&online) && device_hw_audio_ready() && (sensing || active);
        device_hw_audio_capture(capture);
        if (!capture) {
            previous_samples = 0;
            previous_active = false;
            voice_gate = (device_voice_gate_t){0};
            rejected_playback = 0;
            vTaskDelay(pdMS_TO_TICKS(20));
            continue;
        }
        size_t samples = 0;
        bool voiced = false;
        esp_err_t result = device_hw_audio_read(pcm, DEVICE_HW_AUDIO_MAX_SAMPLES, &samples, &voiced);
        if (result != ESP_OK || !samples) {
            if (result != ESP_ERR_TIMEOUT && sensing && atomic_load(&sense_id) == current_sense) {
                atomic_store(&sense_audio_error, 1);
            }
            vTaskDelay(pdMS_TO_TICKS(10));
            continue;
        }
        if (sensing && atomic_load(&sense_id) == current_sense) {
            unsigned remaining = atomic_load(&sense_samples);
            unsigned count = remaining < samples ? remaining : samples;
            if (count && !send_pcm(SENSE_PCM, current_sense, pcm, count)) atomic_store(&sense_audio_error, 1);
            if (count && current_sense == atomic_load(&sense_id)) {
                atomic_compare_exchange_strong(&sense_samples, &remaining, remaining - count);
            }
        }
        if (!atomic_load(&online) || !active || current_enrollment().id || atomic_load(&enrollment_capture)) {
            previous_samples = 0;
            previous_active = false;
            voice_gate = (device_voice_gate_t){0};
            continue;
        }
        if (!previous_active) previous_samples = 0;
        previous_active = true;
        uint32_t speech = atomic_load(&speaking);
        uint32_t play = atomic_load(&playing);
        if (play && !speech) {
            uint32_t now_ms = (uint32_t)(esp_timer_get_time() / 1000);
            bool in_playback_warmup = atomic_load(&playback_audio_id) != play ||
                                      (uint32_t)(now_ms - atomic_load(&playback_audio_started_ms)) < PLAYBACK_AEC_WARMUP_MS;
            if (in_playback_warmup) {
                voiced = false;
            }
        }
        unsigned floor_rms = speech ? SPEECH_CONTINUATION_RMS : play ? PLAYBACK_NEAR_END_RMS : IDLE_NEAR_END_RMS;
        uint32_t mean_square = voiced ? speech_mean_square(pcm, samples) : 0;
        voiced = voiced && mean_square >= floor_rms * floor_rms;
        if (play && play == capture_play && !speech && !voiced && voice_gate.playback_id == play &&
            voice_gate.frames >= 2 && rejected_playback != play) {
            log_playback_voice(play, "ignored short voice", &voice_gate);
            rejected_playback = play;
        }
        bool confirmed = device_voice_gate_update(&voice_gate, play, voiced && !speech && play == capture_play,
                                                  samples, mean_square, RATE * PLAYBACK_VOICE_MS / 1000);
        if (confirmed) {
            if (!atomic_load(&autonomous) && !play) {
                previous_samples = 0;
                continue;
            }
            speech = (esp_random() & 0x7fffffffU) | 0x80000000U;
            atomic_store(&speaking, speech);
            turn_samples = 0;
            quiet_samples = 0;
            encoder.used = 0;
            if (atomic_load(&opus_enabled)) device_opus_reset_tx();
            bool interrupted = play && atomic_compare_exchange_strong(&playing, &play, 0);
            if (interrupted) {
                device_hw_audio_stop();
                log_playback_voice(play, "interrupted by speech", &voice_gate);
            }
            send_status("speech.start", speech, NULL, NULL);
            if (interrupted) {
                send_status("play.done", play, "interrupted", NULL);
            }
            voice_gate = (device_voice_gate_t){0};
            for (size_t offset = 0; offset < previous_samples;) {
                size_t batch = previous_samples - offset;
                if (batch > DEVICE_HW_AUDIO_MAX_SAMPLES) batch = DEVICE_HW_AUDIO_MAX_SAMPLES;
                if (!send_speech(&encoder, speech, previous + offset, batch)) break;
                offset += batch;
            }
            previous_samples = 0;
        }
        if (speech && speech == atomic_load(&speaking)) {
            bool sent = send_speech(&encoder, speech, pcm, samples);
            turn_samples += samples;
            quiet_samples = voiced ? 0 : quiet_samples + samples;
            if (!sent || quiet_samples >= RATE * 3 / 5 || turn_samples >= RATE * 20) {
                if (atomic_compare_exchange_strong(&speaking, &speech, 0)) {
                    if (sent && encoder.used) {
                        int16_t padding[CHUNK] = {0};
                        sent = send_speech(&encoder, speech, padding, CHUNK - encoder.used);
                    }
                    send_status("speech.end", speech, sent ? NULL : "failed", sent ? NULL : "audio transmission failed");
                }
            }
        } else {
            size_t drop = previous_samples + samples > PREROLL ? previous_samples + samples - PREROLL : 0;
            if (drop) memmove(previous, previous + drop, (previous_samples - drop) * sizeof(int16_t));
            previous_samples -= drop;
            memcpy(previous + previous_samples, pcm, samples * sizeof(int16_t));
            previous_samples += samples;
        }
    }
}

static void ui_task(void *arg)
{
    (void)arg;
    bool raw = gpio_get_level(GPIO_NUM_0) != 0;
    bool stable = raw;
    unsigned unchanged = 0;
    char visible[52] = "";
    TickType_t tick = xTaskGetTickCount();
    while (true) {
        bool sampled = gpio_get_level(GPIO_NUM_0) != 0;
        if (sampled != raw) {
            raw = sampled;
            unchanged = 0;
        }
        if (unchanged < 5) unchanged++;
        if (unchanged == 5 && raw != stable) {
            stable = raw;
            if (!stable) {
                if (confirm_enrollment()) continue;
                uint32_t enrolling = atomic_load(&enrollment_capture);
                if (enrolling) {
                    uint32_t sense = enrolling;
                    if (atomic_compare_exchange_strong(&sense_id, &sense, 0)) {
                        atomic_store(&sense_audio_armed, false);
                        send_status("sense.done", enrolling, "interrupted", "enrollment cancelled locally");
                    }
                    clear_enrollment(enrolling);
                    continue;
                }
                bool enabled = !atomic_load(&autonomous);
                atomic_store(&autonomous, enabled);
                if (!enabled) {
                    uint32_t speech = atomic_exchange(&speaking, 0);
                    if (speech) send_status("speech.end", speech, "failed", "disabled locally");
                    uint32_t play = atomic_load(&playing);
                    if (play) finish_play(play, "interrupted", NULL);
                    uint32_t sense = atomic_exchange(&sense_id, 0);
                    atomic_store(&sense_audio_armed, false);
                    if (sense) send_status("sense.done", sense, "failed", "cancelled locally");
                }
                ESP_LOGI(TAG, "GPIO0 autonomy %s", enabled ? "ON" : "OFF");
                if (atomic_load(&online)) send_text(enabled ? "{\"type\":\"state\",\"autonomous\":true}"
                                                              : "{\"type\":\"state\",\"autonomous\":false}");
            }
        }
        char state[sizeof(visible)];
        struct enrollment_prompt prompt = current_enrollment();
        uint32_t now_ms = esp_timer_get_time() / 1000;
        if (prompt.id && (int32_t)(prompt.expires_ms - now_ms) <= 0) {
            clear_enrollment(prompt.id);
            send_status("enroll.confirm", prompt.id, "timeout", "enrollment confirmation expired");
            prompt = (struct enrollment_prompt){0};
        }
        const char *activity = atomic_load(&playing) ? "PLAYING" : atomic_load(&speaking) ? "LISTENING" :
                               atomic_load(&sense_id) ? "SENSING" : "IDLE";
        if (prompt.id) {
            snprintf(state, sizeof(state), "KAIROS\n%s ENROLLMENT\nPRESS BOOT", prompt.modality == ENROLLMENT_VOICE ? "VOICE" : "FACE");
        } else if (atomic_load(&enrollment_capture)) {
            snprintf(state, sizeof(state), "KAIROS\nENROLLING\nBOOT: CANCEL");
        } else {
            snprintf(state, sizeof(state), "KAIROS\n%s / %s\n%s", atomic_load(&autonomous) ? "ON" : "OFF",
                     atomic_load(&online) ? "ONLINE" : "OFFLINE", activity);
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
        vTaskDelayUntil(&tick, pdMS_TO_TICKS(10));
    }
}

static void wifi_event(void *arg, esp_event_base_t base, int32_t event, void *data)
{
    (void)arg;
    if (base == WIFI_EVENT && (event == WIFI_EVENT_STA_START || event == WIFI_EVENT_STA_DISCONNECTED)) {
        esp_wifi_connect();
    } else if (base == IP_EVENT && event == IP_EVENT_STA_GOT_IP) {
        ip_event_got_ip_t *ip = data;
        ESP_LOGI(TAG, "hotspot " IPSTR ", internal free=%zu largest=%zu", IP2STR(&ip->ip_info.ip),
                 heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT),
                 heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT));
        if (!esp_websocket_client_is_connected(socket_client)) {
            esp_err_t result = esp_websocket_client_start(socket_client);
            if (result != ESP_OK && result != ESP_ERR_INVALID_STATE) {
                ESP_LOGW(TAG, "gateway start: %s", esp_err_to_name(result));
            }
        }
    }
}

esp_err_t device_session_start(void)
{
    opus_ready = device_opus_init() == ESP_OK;
    snprintf(boot_id, sizeof(boot_id), "%08lx%08lx", (unsigned long)esp_random(), (unsigned long)esp_random());
    gpio_config_t button = {
        .pin_bit_mask = 1ULL << GPIO_NUM_0, .mode = GPIO_MODE_INPUT, .pull_up_en = GPIO_PULLUP_ENABLE,
    };
    ESP_ERROR_CHECK(gpio_config(&button));
    const uint32_t external = MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT;
    playback_queue = xQueueCreateWithCaps(24, sizeof(struct playback_item), external);
    sense_queue = xQueueCreate(1, sizeof(struct sense_job));
    if (!playback_queue || !sense_queue) return ESP_ERR_NO_MEM;

    const esp_websocket_client_config_t config = {
        .uri = KAIROS_DEVICE_GATEWAY_URL,
        .headers = "Authorization: Bearer " KAIROS_DEVICE_GATEWAY_TOKEN "\r\n",
#ifdef KAIROS_DEVICE_GATEWAY_CERT
        .cert_pem = KAIROS_DEVICE_GATEWAY_CERT,
#endif
        .network_timeout_ms = 2000, .reconnect_timeout_ms = 1500,
        .ping_interval_sec = 10, .task_stack = 8192, .buffer_size = 2048,
    };
    socket_client = esp_websocket_client_init(&config);
    if (!socket_client) return ESP_FAIL;
    ESP_ERROR_CHECK(esp_websocket_register_events(socket_client, WEBSOCKET_EVENT_ANY, on_socket, NULL));
    if (xTaskCreateWithCaps(play_task, "kairos-play", 49152, NULL, 7, NULL, external) != pdPASS ||
        xTaskCreateWithCaps(capture_task, "kairos-capture", 65536, NULL, 7, NULL, external) != pdPASS ||
        xTaskCreateWithCaps(sense_task, "kairos-sense", 16384, NULL, 5, NULL, external) != pdPASS ||
        xTaskCreateWithCaps(ui_task, "kairos-ui", 8192, NULL, 3, NULL, external) != pdPASS) return ESP_ERR_NO_MEM;

    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());
    if (!esp_netif_create_default_wifi_sta()) return ESP_ERR_NO_MEM;
    wifi_init_config_t wifi_init = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&wifi_init));
    ESP_ERROR_CHECK(esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, wifi_event, NULL));
    ESP_ERROR_CHECK(esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, wifi_event, NULL));
    wifi_config_t wifi = {
        .sta = { .ssid = KAIROS_WIFI_SSID, .password = KAIROS_WIFI_PASSWORD, .threshold.authmode = WIFI_AUTH_WPA2_PSK },
    };
    ESP_ERROR_CHECK(esp_wifi_set_storage(WIFI_STORAGE_RAM));
    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
    ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_STA, &wifi));
    ESP_ERROR_CHECK(esp_wifi_start());
    ESP_ERROR_CHECK(esp_wifi_set_ps(WIFI_PS_NONE));
    return ESP_OK;
}

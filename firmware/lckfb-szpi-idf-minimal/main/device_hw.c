#include "device_hw.h"
#include "device_controls.h"

#include <ctype.h>
#include <math.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "driver/gpio.h"
#include "driver/i2c_master.h"
#include "driver/i2s_std.h"
#include "driver/i2s_tdm.h"
#include "driver/ledc.h"
#include "driver/spi_master.h"
#include "esp_afe_sr_iface.h"
#include "esp_afe_sr_models.h"
#include "esp_camera.h"
#include "esp_check.h"
#include "esp_codec_dev.h"
#include "esp_codec_dev_defaults.h"
#include "esp_heap_caps.h"
#include "esp_lcd_panel_commands.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "img_converters.h"
#include "nvs.h"

enum {
    BOARD_I2C = I2C_NUM_0,
    AUDIO_PORT = I2S_NUM_1,
    PCA_ADDRESS = 0x19,
    PCA_INPUT = 0x00,
    PCA_OUTPUT = 0x01,
    PCA_DIRECTION = 0x03,
    PCA_LCD_CS = 1 << 0,
    PCA_PA_ENABLE = 1 << 1,
    PCA_CAMERA_POWER_DOWN = 1 << 2,
    LCD_WIDTH = DEVICE_PANEL_WIDTH,
    LCD_HEIGHT = DEVICE_PANEL_HEIGHT,
    LCD_STRIP_ROWS = 8,
    LCD_MARGIN = 16,
    LCD_TEXT_SCALE = 3,
    LCD_SPI_CLOCK_HZ = 10000000,
    LCD_BACKLIGHT_DUTY = 900,
    LCD_LANDSCAPE_BGR = 0x68,
    LCD_RGB565 = 0x55,
    LCD_ACCENT_COLOR = 0x5d0c,
    LCD_LOGO_X = 3,
    LCD_LOGO_Y = 8,
    LCD_LOGO_WIDTH = 160,
    LCD_LOGO_HEIGHT = 64,
    LCD_PLATE_WIDTH = 134,
    LCD_PLATE_HEIGHT = 40,
    VOLUME_TOP = 176,
    VOLUME_LEFT = 28,
    VOLUME_RIGHT = LCD_WIDTH - 1 - VOLUME_LEFT,
    VOLUME_TRACK_Y = 217,
    VOLUME_DEFAULT = 75,
    TOUCH_POLL_US = 25000,
    ATTITUDE_POLL_US = 60000,
    ATTITUDE_STILL_SAMPLES = 12,
    AUDIO_TDM_SLOTS = 4,
    AUDIO_SLOT_MIC1 = 0,
    AUDIO_SLOT_REFERENCE = 1,
    AUDIO_SLOT_MIC2 = 2,
    AUDIO_DMA_DESCRIPTORS = 4,
    AUDIO_DMA_FRAME_SAMPLES = 160,
    AUDIO_DMA_DRAIN_MS = AUDIO_DMA_DESCRIPTORS * AUDIO_DMA_FRAME_SAMPLES * 1000 / DEVICE_HW_AUDIO_RATE,
};

static const char *TAG = "kairos_hw";
static const bool dual_mic = KAIROS_DUAL_MIC;
static i2c_master_bus_handle_t board_bus;
static i2c_master_dev_handle_t expander;
static uint8_t expander_output;
static SemaphoreHandle_t expander_lock;
static i2s_chan_handle_t audio_rx;
static i2s_chan_handle_t audio_tx;
static esp_codec_dev_handle_t microphone;
static esp_codec_dev_handle_t speaker;
static const esp_afe_sr_iface_t *afe;
static esp_afe_sr_data_t *afe_data;
static int16_t *capture_buffer;
static size_t capture_samples;
static TaskHandle_t audio_feeder;
/* Odd generations are active. Only the feeder publishes generations to readers. */
static atomic_uint capture_generation;
static atomic_uint fed_generation;
static bool audio_ok;
static bool camera_ok;
static atomic_bool camera_active;
static atomic_bool duck_audio;
static atomic_bool privacy_block = true;
static atomic_uint mic_level;
static atomic_uint reference_level;
static atomic_uint similarity_percent;
static atomic_bool monitor_echo;
static atomic_uint camera_generation;
static atomic_uint camera_awake_ms;
static atomic_bool display_ok;
static bool touch_ok;
static bool attitude_ok;
static bool status_visible;
static uint8_t speaker_volume = VOLUME_DEFAULT;
static TaskHandle_t volume_store_task;
static SemaphoreHandle_t audio_output_lock;
static bool playback_enabled;
static int64_t playback_stopped_at;
static spi_device_handle_t lcd_spi;
static SemaphoreHandle_t display_lock;
static SemaphoreHandle_t camera_lock;
static uint16_t *display_strip;

static const char *VOLUME_NAMESPACE = "kairos_device";
static const char *VOLUME_KEY = "speaker_volume";

static uint8_t load_volume(void)
{
    nvs_handle_t settings;
    uint8_t volume = VOLUME_DEFAULT;
    esp_err_t err = nvs_open(VOLUME_NAMESPACE, NVS_READONLY, &settings);
    if (err == ESP_OK) {
        err = nvs_get_u8(settings, VOLUME_KEY, &volume);
        nvs_close(settings);
    }
    if (err != ESP_OK && err != ESP_ERR_NVS_NOT_FOUND) {
        ESP_LOGW(TAG, "reading speaker volume: %s", esp_err_to_name(err));
    }
    return err == ESP_OK && volume <= 100 ? volume : VOLUME_DEFAULT;
}

static void store_volume(void *argument)
{
    (void)argument;
    uint32_t pending = 0;
    TickType_t wait = portMAX_DELAY;
    while (true) {
        xTaskNotifyWait(0, 0, &pending, wait);
        nvs_handle_t settings;
        esp_err_t err = nvs_open(VOLUME_NAMESPACE, NVS_READWRITE, &settings);
        if (err == ESP_OK) {
            err = nvs_set_u8(settings, VOLUME_KEY, pending);
            if (err == ESP_OK) {
                err = nvs_commit(settings);
            }
            nvs_close(settings);
        }
        if (err != ESP_OK) {
            ESP_LOGW(TAG, "saving speaker volume: %s", esp_err_to_name(err));
        }
        wait = err == ESP_OK ? portMAX_DELAY : pdMS_TO_TICKS(1000);
    }
}

static esp_err_t set_speaker_volume(int volume)
{
    esp_err_t err = esp_codec_dev_set_out_vol(speaker, volume);
    /* The codec's gain curve has a floor. Mute explicitly at zero. */
    if (err == ESP_OK && (volume == 0 || speaker_volume == 0)) {
        err = esp_codec_dev_set_out_mute(speaker, volume == 0);
    }
    if (err == ESP_OK) {
        speaker_volume = volume;
    }
    return err;
}

static esp_err_t expander_write(uint8_t reg, uint8_t value)
{
    const uint8_t data[] = {reg, value};
    return i2c_master_transmit(expander, data, sizeof(data), 100);
}

/* LCD writes and playback can change separate PCA9557 bits concurrently. */
static esp_err_t expander_apply(uint8_t mask, bool high, bool probe)
{
    if (xSemaphoreTake(expander_lock, portMAX_DELAY) != pdTRUE) {
        return ESP_ERR_TIMEOUT;
    }
    const bool locked = atomic_load(&privacy_block);
    if (locked && ((mask == PCA_PA_ENABLE && high) ||
                   (mask == PCA_CAMERA_POWER_DOWN && !high && !probe))) {
        xSemaphoreGive(expander_lock);
        return ESP_ERR_INVALID_STATE;
    }
    uint8_t next = high ? expander_output | mask : expander_output & ~mask;
    if (locked || atomic_load(&privacy_block)) {
        /* The boot-time camera probe is the only exception to PWDN. Never
         * leave PA enabled, even when the camera failed initialization. */
        next &= ~PCA_PA_ENABLE;
        if (!probe) next |= PCA_CAMERA_POWER_DOWN;
    }
    esp_err_t err = expander_write(PCA_OUTPUT, next);
    if (err == ESP_OK) {
        expander_output = next;
    }
    xSemaphoreGive(expander_lock);
    return err;
}

static esp_err_t expander_set(uint8_t mask, bool high)
{
    return expander_apply(mask, high, false);
}

static esp_err_t init_control_bus(void)
{
    const i2c_master_bus_config_t bus_config = {
        .i2c_port = BOARD_I2C,
        .sda_io_num = GPIO_NUM_1,
        .scl_io_num = GPIO_NUM_2,
        .clk_source = I2C_CLK_SRC_DEFAULT,
        .glitch_ignore_cnt = 7,
        .flags.enable_internal_pullup = true,
    };
    const i2c_device_config_t expander_config = {
        .dev_addr_length = I2C_ADDR_BIT_LEN_7,
        .device_address = PCA_ADDRESS,
        .scl_speed_hz = 100000,
    };
    ESP_RETURN_ON_ERROR(i2c_new_master_bus(&bus_config, &board_bus), TAG, "I2C bus");
    ESP_RETURN_ON_ERROR(i2c_master_bus_add_device(board_bus, &expander_config, &expander),
                        TAG, "PCA9557");
    expander_lock = xSemaphoreCreateMutex();
    if (expander_lock == NULL) {
        return ESP_ERR_NO_MEM;
    }
    expander_output = PCA_LCD_CS | PCA_CAMERA_POWER_DOWN;
    ESP_RETURN_ON_ERROR(expander_write(PCA_OUTPUT, expander_output), TAG, "PCA9557 outputs");
    return expander_write(PCA_DIRECTION, 0xf8);
}

static esp_err_t init_i2s(void)
{
    i2s_chan_config_t channels = I2S_CHANNEL_DEFAULT_CONFIG(AUDIO_PORT, I2S_ROLE_MASTER);
    channels.dma_desc_num = AUDIO_DMA_DESCRIPTORS;
    channels.dma_frame_num = AUDIO_DMA_FRAME_SAMPLES;
    channels.auto_clear_after_cb = true;
    ESP_RETURN_ON_ERROR(i2s_new_channel(&channels, &audio_tx, &audio_rx), TAG, "I2S channels");

    const i2s_std_config_t playback = {
        .clk_cfg = I2S_STD_CLK_DEFAULT_CONFIG(DEVICE_HW_AUDIO_RATE),
        .slot_cfg = I2S_STD_PHILIPS_SLOT_DEFAULT_CONFIG(I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_STEREO),
        .gpio_cfg = {
            .mclk = GPIO_NUM_38, .bclk = GPIO_NUM_14, .ws = GPIO_NUM_13,
            .dout = GPIO_NUM_45, .din = I2S_GPIO_UNUSED,
        },
    };
    const i2s_tdm_config_t recording = {
        .clk_cfg = I2S_TDM_CLK_DEFAULT_CONFIG(DEVICE_HW_AUDIO_RATE),
        .slot_cfg = I2S_TDM_PHILIPS_SLOT_DEFAULT_CONFIG(
            I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_STEREO,
            I2S_TDM_SLOT0 | I2S_TDM_SLOT1 | I2S_TDM_SLOT2 | I2S_TDM_SLOT3),
        .gpio_cfg = {
            .mclk = GPIO_NUM_38, .bclk = GPIO_NUM_14, .ws = GPIO_NUM_13,
            .dout = I2S_GPIO_UNUSED, .din = GPIO_NUM_12,
        },
    };
    ESP_RETURN_ON_ERROR(i2s_channel_init_std_mode(audio_tx, &playback), TAG, "I2S playback");
    ESP_RETURN_ON_ERROR(i2s_channel_init_tdm_mode(audio_rx, &recording), TAG, "I2S recording");
    ESP_RETURN_ON_ERROR(i2s_channel_enable(audio_tx), TAG, "I2S playback enable");
    return i2s_channel_enable(audio_rx);
}

static esp_err_t init_codecs(void)
{
    audio_codec_i2s_cfg_t data_config = {.port = AUDIO_PORT, .rx_handle = audio_rx, .tx_handle = audio_tx};
    audio_codec_i2c_cfg_t control = {
        .port = BOARD_I2C, .addr = ES8311_CODEC_DEFAULT_ADDR, .bus_handle = board_bus,
    };
    es8311_codec_cfg_t dac = {
        .ctrl_if = audio_codec_new_i2c_ctrl(&control),
        .gpio_if = audio_codec_new_gpio(),
        .codec_mode = ESP_CODEC_DEV_WORK_MODE_DAC,
        .pa_pin = GPIO_NUM_NC,
        .use_mclk = true,
        .hw_gain = {.pa_voltage = 5.0, .codec_dac_voltage = 3.3},
    };
    control.addr = 0x82;  /* ES7210 address in the codec library's 8-bit form. */
    es7210_codec_cfg_t adc = {
        .ctrl_if = audio_codec_new_i2c_ctrl(&control),
        .mic_selected = ES7120_SEL_MIC1 | ES7120_SEL_MIC2 | ES7120_SEL_MIC3 | ES7120_SEL_MIC4,
    };
    const audio_codec_data_if_t *data = audio_codec_new_i2s_data(&data_config);
    if (data == NULL || dac.ctrl_if == NULL || dac.gpio_if == NULL || adc.ctrl_if == NULL) {
        return ESP_ERR_NO_MEM;
    }
    esp_codec_dev_cfg_t output = {
        .dev_type = ESP_CODEC_DEV_TYPE_OUT, .codec_if = es8311_codec_new(&dac), .data_if = data,
    };
    esp_codec_dev_cfg_t input = {
        .dev_type = ESP_CODEC_DEV_TYPE_IN, .codec_if = es7210_codec_new(&adc), .data_if = data,
    };
    if (output.codec_if == NULL || input.codec_if == NULL) {
        return ESP_FAIL;
    }
    speaker = esp_codec_dev_new(&output);
    microphone = esp_codec_dev_new(&input);
    if (speaker == NULL || microphone == NULL) {
        return ESP_ERR_NO_MEM;
    }

    /* Four-slot ES7210 Philips TDM is MIC1, MIC3, MIC2, MIC4. Keep all four
     * wire slots for the clocks. The RX DMA packs only the selected slots. */
    uint16_t input_slots = ESP_CODEC_DEV_MAKE_CHANNEL_MASK(AUDIO_SLOT_MIC1) |
                           ESP_CODEC_DEV_MAKE_CHANNEL_MASK(AUDIO_SLOT_REFERENCE);
    if (dual_mic) input_slots |= ESP_CODEC_DEV_MAKE_CHANNEL_MASK(AUDIO_SLOT_MIC2);
    esp_codec_dev_sample_info_t capture_format = {
        .bits_per_sample = 16, .channel = AUDIO_TDM_SLOTS, .sample_rate = DEVICE_HW_AUDIO_RATE,
        .channel_mask = input_slots,
    };
    esp_codec_dev_sample_info_t playback_format = {
        .bits_per_sample = 16, .channel = 1, .sample_rate = DEVICE_HW_AUDIO_RATE,
    };
    ESP_RETURN_ON_ERROR(esp_codec_dev_open(microphone, &capture_format), TAG, "ES7210 open");
    /* Gain masks use physical MIC numbers, independent of the TDM slot order. */
    ESP_RETURN_ON_ERROR(esp_codec_dev_set_in_channel_gain(microphone, ESP_CODEC_DEV_MAKE_CHANNEL_MASK(0), 28.0f),
                        TAG, "ES7210 microphone gain");
    if (dual_mic) {
        ESP_RETURN_ON_ERROR(esp_codec_dev_set_in_channel_gain(microphone, ESP_CODEC_DEV_MAKE_CHANNEL_MASK(1), 28.0f),
                            TAG, "ES7210 second microphone gain");
    }
    ESP_RETURN_ON_ERROR(esp_codec_dev_set_in_channel_gain(microphone, ESP_CODEC_DEV_MAKE_CHANNEL_MASK(2), 0.0f),
                        TAG, "ES7210 reference gain");
    ESP_RETURN_ON_ERROR(esp_codec_dev_open(speaker, &playback_format), TAG, "ES8311 open");
    return set_speaker_volume(load_volume());
}

/* RX selects [MIC1, MIC3/reference, MIC2]. Feed ESP-SR [MIC1, MIC2, reference]. */
static void reorder_dual_mic_samples(int16_t *pcm, size_t samples)
{
    for (size_t offset = 0; offset < samples; offset += 3) {
        int16_t reference = pcm[offset + AUDIO_SLOT_REFERENCE];
        pcm[offset + AUDIO_SLOT_REFERENCE] = pcm[offset + AUDIO_SLOT_MIC2];
        pcm[offset + AUDIO_SLOT_MIC2] = reference;
    }
}

/* Compare raw microphone and physical playback reference, before AEC.
 * Only levels and peak normalized correlation survive the current DMA block. */
static void acoustic_levels(const int16_t *x, size_t samples, size_t channels)
{
    size_t n = samples / channels;
    if (n < 96) return;
    size_t ref = channels - 1;
    unsigned count = 0;
    int64_t mic = 0, speaker = 0;
    for (size_t i = 32; i < n; i += 4) {
        int32_t a = x[i * channels];
        int32_t b = x[i * channels + ref];
        mic += a * a;
        speaker += b * b;
        count++;
    }
    unsigned level = (unsigned)sqrtf((float)mic / count);
    unsigned far = (unsigned)sqrtf((float)speaker / count);
    float best = 0;
    if (mic && far >= 15) {
        /* Reference may precede acoustic arrival by several samples. */
        for (size_t delay = 0; delay <= 32; ++delay) {
            int64_t cross = 0, ref_energy = 0;
            for (size_t i = 32; i < n; i += 4) {
                int32_t a = x[i * channels];
                int32_t b = x[(i - delay) * channels + ref];
                cross += a * b;
                ref_energy += b * b;
            }
            if (ref_energy) {
                float corr2 = ((float)cross * cross) / ((float)mic * ref_energy);
                if (corr2 > best) best = corr2;
            }
        }
    }
    atomic_store(&mic_level, level);
    atomic_store(&reference_level, far);
    atomic_store(&similarity_percent, (unsigned)(100 * sqrtf(best)));
}

void device_hw_acoustic_levels(unsigned *mic, unsigned *reference, unsigned *similarity)
{
    *mic = atomic_load(&mic_level);
    *reference = atomic_load(&reference_level);
    *similarity = atomic_load(&similarity_percent);
}

static void feed_audio(void *argument)
{
    unsigned current_generation = 0;
    while (true) {
        unsigned generation = atomic_load(&capture_generation);
        if (!(generation & 1)) {
            ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
            continue;
        }
        if (generation != current_generation) {
            afe->reset_buffer(afe_data);
            current_generation = generation;
        }
        esp_err_t err = esp_codec_dev_read(microphone, capture_buffer, capture_samples * sizeof(*capture_buffer));
        if (err != ESP_OK) {
            ESP_LOGW(TAG, "ES7210 read failed: %s", esp_err_to_name(err));
            vTaskDelay(pdMS_TO_TICKS(50));
            continue;
        }
        if (generation == atomic_load(&capture_generation)) {
            if (dual_mic) reorder_dual_mic_samples(capture_buffer, capture_samples);
            if (atomic_load(&privacy_block)) continue;
            if (atomic_load(&monitor_echo)) {
                acoustic_levels(capture_buffer, capture_samples, dual_mic ? 3 : 2);
            }
            if (afe->feed(afe_data, capture_buffer) >= 0) {
                atomic_store(&fed_generation, generation);
            }
        }
    }
}

static esp_err_t init_audio(void)
{
    ESP_RETURN_ON_ERROR(init_i2s(), TAG, "audio peripheral");
    ESP_RETURN_ON_ERROR(init_codecs(), TAG, "audio codecs");
    const char *format = dual_mic ? "MMR" : "MR";
    /* ESP-SR 2.0.1's VC profile selects one microphone. Use the SR profile
     * with speech enhancement to exercise both microphones in the test build. */
    afe_config_t *config = afe_config_init(format, NULL, AFE_TYPE_SR, AFE_MODE_LOW_COST);
    if (config == NULL) {
        return ESP_ERR_NO_MEM;
    }
    config->aec_init = true;
    config->vad_init = true;
    config->vad_min_speech_ms = 96;
    config->vad_delay_ms = 0;  /* The device session keeps its own pre-roll. */
    config->vad_mute_playback = false;
    config->vad_model_name = NULL;  /* ESP-SR's built-in VAD needs no model partition. */
    config->wakenet_init = false;
    config->memory_alloc_mode = AFE_MEMORY_ALLOC_MORE_PSRAM;
    if (dual_mic) {
        config->se_init = true;
        afe_config_check(config);
        if (!config->aec_init || !config->se_init || config->pcm_config.total_ch_num != 3 ||
            config->pcm_config.mic_num != 2 || config->pcm_config.ref_num != 1) {
            ESP_LOGE(TAG, "ESP-SR did not accept the requested dual-microphone AEC and SE configuration");
            afe_config_free(config);
            return ESP_ERR_NOT_SUPPORTED;
        }
    }
    afe = esp_afe_handle_from_config(config);
    afe_data = afe != NULL ? afe->create_from_config(config) : NULL;
    afe_config_free(config);
    if (afe_data == NULL) {
        return ESP_FAIL;
    }
    int frame_samples = afe->get_feed_chunksize(afe_data);
    int channels = afe->get_feed_channel_num(afe_data);
    if (frame_samples <= 0 || channels != (dual_mic ? 3 : 2)) {
        return ESP_ERR_INVALID_SIZE;
    }
    capture_samples = frame_samples * channels;
    capture_buffer = heap_caps_malloc(capture_samples * sizeof(*capture_buffer), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    audio_output_lock = xSemaphoreCreateMutex();
    if (capture_buffer == NULL || audio_output_lock == NULL) {
        return ESP_ERR_NO_MEM;
    }
    ESP_LOGI(TAG, "AFE %s feed=%d fetch=%d, input=%s", format, frame_samples,
             afe->get_fetch_chunksize(afe_data), dual_mic ? "MIC1,MIC2,MIC3/ref" : "MIC1,MIC3/ref");
    return xTaskCreateWithCaps(feed_audio, "kairos-afe-feed", 64 * 1024, NULL, 8, &audio_feeder,
                               MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) == pdPASS ? ESP_OK : ESP_ERR_NO_MEM;
}

void device_hw_audio_capture(bool enabled)
{
    if (!audio_ok) {
        return;
    }
    unsigned generation = atomic_load(&capture_generation);
    enabled = enabled && !atomic_load(&privacy_block);
    if (enabled != (bool)(generation & 1)) {
        if (!atomic_compare_exchange_strong(&capture_generation, &generation, generation + 1)) return;
        if (enabled && atomic_load(&privacy_block)) {
            unsigned expected = generation + 1;
            atomic_compare_exchange_strong(&capture_generation, &expected, generation + 2);
            return;
        }
        if (enabled) {
            xTaskNotifyGive(audio_feeder);
        }
    }
}

void device_hw_set_privacy(bool blocked)
{
    atomic_store(&privacy_block, blocked);
    if (blocked) {
        device_hw_audio_capture(false);
        atomic_fetch_add(&camera_generation, 1);
        device_hw_audio_duck(false);
        atomic_store(&monitor_echo, false);
        atomic_store(&mic_level, 0);
        atomic_store(&reference_level, 0);
        atomic_store(&similarity_percent, 0);
    }
}

esp_err_t device_hw_power_down(void)
{
    if (!atomic_load(&privacy_block)) return ESP_ERR_INVALID_STATE;
    /* One PCA9557 transaction revokes both amplifier and camera, independent
     * of queued DMA, camera compression and websocket locks. */
    esp_err_t result = expander_set(PCA_CAMERA_POWER_DOWN, true);
    if (result == ESP_OK) atomic_store(&camera_active, false);
    if (audio_ok && xSemaphoreTake(audio_output_lock, pdMS_TO_TICKS(80)) == pdTRUE) {
        playback_enabled = false;
        playback_stopped_at = esp_timer_get_time();
        xSemaphoreGive(audio_output_lock);
    } else if (audio_ok) {
        result = ESP_ERR_TIMEOUT;
    }
    return result;
}

esp_err_t device_hw_audio_read(int16_t *pcm, size_t capacity_samples,
                               size_t *samples_read, bool *speech)
{
    if (pcm == NULL || samples_read == NULL || speech == NULL) {
        return ESP_ERR_INVALID_ARG;
    }
    *samples_read = 0;
    *speech = false;
    unsigned generation = atomic_load(&capture_generation);
    if (!audio_ok || !(generation & 1)) {
        return ESP_ERR_INVALID_STATE;
    }
    if (atomic_load(&fed_generation) != generation) {
        vTaskDelay(1);
        return ESP_ERR_TIMEOUT;
    }
    const afe_fetch_result_t *result = afe->fetch_with_delay(afe_data, pdMS_TO_TICKS(50));
    if (result == NULL || result->ret_value != ESP_OK || result->data_size <= 0) {
        return ESP_ERR_TIMEOUT;
    }
    if (atomic_load(&capture_generation) != generation) {
        return ESP_ERR_INVALID_STATE;
    }
    size_t samples = result->data_size / sizeof(*pcm);
    if (samples > capacity_samples) {
        return ESP_ERR_INVALID_SIZE;
    }
    memcpy(pcm, result->data, samples * sizeof(*pcm));
    *samples_read = samples;
    *speech = result->vad_state == VAD_SPEECH;
    return ESP_OK;
}

void device_hw_audio_duck(bool enabled)
{
    atomic_store(&duck_audio, enabled);
}

esp_err_t device_hw_audio_start(void)
{
    if (!audio_ok) {
        return ESP_ERR_INVALID_STATE;
    }
    if (xSemaphoreTake(audio_output_lock, pdMS_TO_TICKS(70)) != pdTRUE) {
        return ESP_ERR_TIMEOUT;
    }
    esp_err_t err = ESP_OK;
    if (!playback_enabled) {
        /* Keep the analog reference and ADC clocks live while queued audio drains. */
        int64_t resume_at = playback_stopped_at + (AUDIO_DMA_DRAIN_MS + 10) * 1000;
        int64_t wait_ms = (resume_at - esp_timer_get_time() + 999) / 1000;
        if (wait_ms > 0) {
            vTaskDelay(pdMS_TO_TICKS(wait_ms) + 1);
        }
        err = expander_set(PCA_PA_ENABLE, true);
        playback_enabled = err == ESP_OK;
        atomic_store(&monitor_echo, playback_enabled);
    }
    xSemaphoreGive(audio_output_lock);
    return err;
}

esp_err_t device_hw_audio_stop(void)
{
    if (!audio_ok) {
        return ESP_ERR_INVALID_STATE;
    }
    if (xSemaphoreTake(audio_output_lock, pdMS_TO_TICKS(70)) != pdTRUE) {
        return ESP_ERR_TIMEOUT;
    }
    playback_enabled = false;
    atomic_store(&monitor_echo, false);
    device_hw_audio_duck(false);
    playback_stopped_at = esp_timer_get_time();
    esp_err_t err = expander_set(PCA_PA_ENABLE, false);
    xSemaphoreGive(audio_output_lock);
    return err;
}

esp_err_t device_hw_audio_write(const int16_t *pcm, size_t samples)
{
    if (pcm == NULL || samples == 0 || samples > DEVICE_HW_AUDIO_WRITE_MAX_SAMPLES) {
        return ESP_ERR_INVALID_ARG;
    }
    if (!audio_ok) {
        return ESP_ERR_INVALID_STATE;
    }
    if (xSemaphoreTake(audio_output_lock, pdMS_TO_TICKS(70)) != pdTRUE) {
        return ESP_ERR_TIMEOUT;
    }
    esp_err_t err = ESP_ERR_INVALID_STATE;
    if (playback_enabled && !atomic_load(&privacy_block)) {
        int16_t reduced[DEVICE_HW_AUDIO_WRITE_MAX_SAMPLES];
        if (atomic_load(&duck_audio)) {
            for (size_t i = 0; i < samples; ++i) reduced[i] = pcm[i] / 6;
            pcm = reduced;
        }
        size_t written = 0;
        err = i2s_channel_write(audio_tx, pcm, samples * sizeof(*pcm), &written, 40);
        if (err == ESP_OK && written != samples * sizeof(*pcm)) {
            err = ESP_ERR_INVALID_SIZE;
        }
    }
    xSemaphoreGive(audio_output_lock);
    return err;
}

static esp_err_t init_camera(void)
{
    /* Initialize on the original internal app_main stack, before the display,
     * Wi-Fi or TLS can fragment DMA memory or contend for the SCCB bus. */
    ESP_RETURN_ON_ERROR(expander_apply(PCA_CAMERA_POWER_DOWN, false, true), TAG, "camera probe");
    const camera_config_t config = {
        .pin_d0 = 16, .pin_d1 = 18, .pin_d2 = 8, .pin_d3 = 17,
        .pin_d4 = 15, .pin_d5 = 6, .pin_d6 = 4, .pin_d7 = 9,
        .pin_xclk = 5, .pin_pclk = 7, .pin_vsync = 3, .pin_href = 46,
        .pin_sccb_sda = -1, .pin_sccb_scl = 2, .sccb_i2c_port = BOARD_I2C,
        .pin_pwdn = -1, .pin_reset = -1,
        .xclk_freq_hz = 20000000, .pixel_format = PIXFORMAT_RGB565,
        .frame_size = FRAMESIZE_QVGA, .fb_count = 2,
        .fb_location = CAMERA_FB_IN_PSRAM, .grab_mode = CAMERA_GRAB_LATEST,
    };
    esp_err_t result = esp_camera_init(&config);
    /* Do not publish, encode or transmit any frame created while probing. */
    ESP_RETURN_ON_ERROR(expander_set(PCA_CAMERA_POWER_DOWN, true), TAG, "camera standby");
    ESP_RETURN_ON_ERROR(result, TAG, "GC0308 initialize");
    camera_lock = xSemaphoreCreateMutex();
    return camera_lock == NULL ? ESP_ERR_NO_MEM : ESP_OK;
}

static esp_err_t wake_camera(unsigned generation)
{
    if (atomic_load(&privacy_block)) return ESP_ERR_INVALID_STATE;
    if (atomic_load(&camera_active)) return ESP_OK;
    ESP_RETURN_ON_ERROR(expander_set(PCA_CAMERA_POWER_DOWN, false), TAG, "camera power");
    atomic_store(&camera_active, true);
    atomic_store(&camera_awake_ms, (uint32_t)(esp_timer_get_time() / 1000));
    if (generation != atomic_load(&camera_generation) || atomic_load(&privacy_block)) {
        device_hw_camera_sleep();
        return ESP_ERR_INVALID_STATE;
    }
    return ESP_OK;
}

bool device_hw_camera_active(void)
{
    return atomic_load(&camera_active);
}

void device_hw_camera_sleep(void)
{
    /* Must also work while another task waits for a frame or compresses it. */
    atomic_fetch_add(&camera_generation, 1);
    if (expander_set(PCA_CAMERA_POWER_DOWN, true) == ESP_OK) {
        atomic_store(&camera_active, false);
    } else {
        ESP_LOGE(TAG, "camera standby request failed");
    }
}

esp_err_t device_hw_capture_frame(int quality, uint8_t **buf, size_t *len, uint32_t *captured_ms)
{
    if (buf == NULL || len == NULL) {
        return ESP_ERR_INVALID_ARG;
    }
    *buf = NULL;
    *len = 0;
    if (!camera_ok) {
        return ESP_ERR_INVALID_STATE;
    }
    if (quality < 20) quality = 20;
    if (quality > 90) quality = 90;
    if (xSemaphoreTake(camera_lock, pdMS_TO_TICKS(40)) != pdTRUE) {
        return ESP_ERR_TIMEOUT;
    }
    unsigned generation = atomic_load(&camera_generation);
    const uint32_t requested = (uint32_t)(esp_timer_get_time() / 1000);
    esp_err_t err = wake_camera(generation);
    if (err == ESP_OK) {
        err = ESP_ERR_TIMEOUT;
        /* A queued buffer can predate a pause or even the current consent. */
        for (unsigned i = 0; i < 5 && generation == atomic_load(&camera_generation); ++i) {
            camera_fb_t *frame = esp_camera_fb_get();
            if (!frame) break;
            const uint32_t stamp = (uint32_t)(frame->timestamp.tv_sec * 1000ULL + frame->timestamp.tv_usec / 1000);
            const uint32_t now = (uint32_t)(esp_timer_get_time() / 1000);
            if (now - stamp > 450 || (int32_t)(stamp - requested) < -75 ||
                (int32_t)(stamp - atomic_load(&camera_awake_ms)) < 0) {
                esp_camera_fb_return(frame);
                continue;
            }
            if (frame->width != 320 || frame->height != 240 || frame->len != 320 * 240 * 2) {
                err = ESP_ERR_INVALID_SIZE;
            } else {
                /* frame2jpg has a fixed-size output buffer. Check the EOI before
                 * sending and retry at lower quality if it truncated a busy scene. */
                for (int q = quality; q >= 20; q -= 15) {
                    if (!frame2jpg(frame, (uint8_t)q, buf, len)) {
                        err = ESP_FAIL;
                        break;
                    }
                    if (*len >= 4 && (*buf)[*len - 2] == 0xff && (*buf)[*len - 1] == 0xd9 &&
                        generation == atomic_load(&camera_generation)) {
                        if (captured_ms) *captured_ms = stamp;
                        err = ESP_OK;
                        break;
                    }
                    free(*buf);
                    *buf = NULL;
                    *len = 0;
                    if (generation != atomic_load(&camera_generation)) break;
                }
            }
            esp_camera_fb_return(frame);
            break;
        }
    }
    xSemaphoreGive(camera_lock);
    return err;
}

esp_err_t device_hw_capture_jpeg_quality(int quality, uint8_t **buf, size_t *len)
{
    return device_hw_capture_frame(quality, buf, len, NULL);
}

esp_err_t device_hw_capture_jpeg(uint8_t **buf, size_t *len)
{
    return device_hw_capture_jpeg_quality(75, buf, len);
}

static esp_err_t display_spi_write(const void *bytes, size_t len, bool data)
{
    ESP_RETURN_ON_ERROR(gpio_set_level(GPIO_NUM_39, data), TAG, "LCD data/command pin");
    spi_transaction_t transaction = {.length = len * 8};
    if (len <= sizeof(transaction.tx_data)) {
        transaction.flags = SPI_TRANS_USE_TXDATA;
        memcpy(transaction.tx_data, bytes, len);
    } else {
        transaction.tx_buffer = bytes;
    }
    return spi_device_polling_transmit(lcd_spi, &transaction);
}

static esp_err_t display_command_selected(uint8_t command, const void *data, size_t len)
{
    ESP_RETURN_ON_ERROR(display_spi_write(&command, sizeof(command), false), TAG, "LCD command");
    return len == 0 ? ESP_OK : display_spi_write(data, len, true);
}

static esp_err_t display_command(uint8_t command, const void *data, size_t len)
{
    ESP_RETURN_ON_ERROR(expander_set(PCA_LCD_CS, false), TAG, "LCD select");
    esp_err_t result = display_command_selected(command, data, len);
    esp_err_t deselect = expander_set(PCA_LCD_CS, true);
    if (result != ESP_OK || deselect != ESP_OK) {
        ESP_LOGE(TAG, "LCD command %02x transfer=%s deselect=%s",
                 command, esp_err_to_name(result), esp_err_to_name(deselect));
    }
    return result == ESP_OK ? deselect : result;
}

static esp_err_t display_region(int x, int y, int width, int rows)
{
    const int last_col = x + width - 1;
    const int last_row = y + rows - 1;
    const uint8_t columns[] = {x >> 8, x & 0xff, last_col >> 8, last_col & 0xff};
    const uint8_t lines[] = {y >> 8, y & 0xff, last_row >> 8, last_row & 0xff};

    ESP_RETURN_ON_ERROR(expander_set(PCA_LCD_CS, false), TAG, "LCD draw select");
    esp_err_t result = display_command_selected(LCD_CMD_CASET, columns, sizeof(columns));
    if (result == ESP_OK) {
        result = display_command_selected(LCD_CMD_RASET, lines, sizeof(lines));
    }
    if (result == ESP_OK) {
        /* The polling transfer waits for DMA completion before releasing CS. */
        result = display_command_selected(LCD_CMD_RAMWR, display_strip,
                                          width * rows * sizeof(*display_strip));
    }
    esp_err_t deselect = expander_set(PCA_LCD_CS, true);
    if (result != ESP_OK || deselect != ESP_OK) {
        ESP_LOGE(TAG, "LCD draw at row %d transfer=%s deselect=%s",
                 y, esp_err_to_name(result), esp_err_to_name(deselect));
    }
    return result == ESP_OK ? deselect : result;
}

/* 5x7 uppercase status glyphs, with each column encoded from top to bottom. */
static const uint8_t status_font[][5] = {
    {0x7e,0x09,0x09,0x09,0x7e}, {0x7f,0x49,0x49,0x49,0x36}, {0x3e,0x41,0x41,0x41,0x22},
    {0x7f,0x41,0x41,0x22,0x1c}, {0x7f,0x49,0x49,0x49,0x41}, {0x7f,0x09,0x09,0x09,0x01},
    {0x3e,0x41,0x49,0x49,0x7a}, {0x7f,0x08,0x08,0x08,0x7f}, {0x00,0x41,0x7f,0x41,0x00},
    {0x20,0x40,0x41,0x3f,0x01}, {0x7f,0x08,0x14,0x22,0x41}, {0x7f,0x40,0x40,0x40,0x40},
    {0x7f,0x02,0x0c,0x02,0x7f}, {0x7f,0x04,0x08,0x10,0x7f}, {0x3e,0x41,0x41,0x41,0x3e},
    {0x7f,0x09,0x09,0x09,0x06}, {0x3e,0x41,0x51,0x21,0x5e}, {0x7f,0x09,0x19,0x29,0x46},
    {0x46,0x49,0x49,0x49,0x31}, {0x01,0x01,0x7f,0x01,0x01}, {0x3f,0x40,0x40,0x40,0x3f},
    {0x1f,0x20,0x40,0x20,0x1f}, {0x3f,0x40,0x38,0x40,0x3f}, {0x63,0x14,0x08,0x14,0x63},
    {0x07,0x08,0x70,0x08,0x07}, {0x61,0x51,0x49,0x45,0x43},
};

static const uint8_t digit_font[][5] = {
    {0x3e,0x51,0x49,0x45,0x3e}, {0x00,0x42,0x7f,0x40,0x00}, {0x42,0x61,0x51,0x49,0x46},
    {0x21,0x41,0x45,0x4b,0x31}, {0x18,0x14,0x12,0x7f,0x10}, {0x27,0x45,0x45,0x45,0x39},
    {0x3c,0x4a,0x49,0x49,0x30}, {0x01,0x71,0x09,0x05,0x03}, {0x36,0x49,0x49,0x49,0x36},
    {0x06,0x49,0x49,0x29,0x1e},
};

static const uint8_t *display_glyph(char value)
{
    static const uint8_t percent[] = {0x63,0x13,0x08,0x64,0x63};
    static const uint8_t slash[] = {0x60,0x18,0x04,0x02,0x01};
    static const uint8_t dot[] = {0x00,0x60,0x60,0x00,0x00};
    static const uint8_t dash[] = {0x08,0x08,0x08,0x08,0x08};
    static const uint8_t colon[] = {0x00,0x36,0x36,0x00,0x00};
    int letter = toupper((unsigned char)value);
    if (letter >= 'A' && letter <= 'Z') return status_font[letter - 'A'];
    if (letter >= '0' && letter <= '9') return digit_font[letter - '0'];
    if (letter == '%') return percent;
    if (letter == '/') return slash;
    if (letter == '.') return dot;
    if (letter == '-') return dash;
    if (letter == ':') return colon;
    return NULL;
}

static esp_err_t display_line(int top, const char *text, uint16_t color, int scale)
{
    const int glyph_width = 6 * scale;
    const int max_text = (LCD_WIDTH - 2 * LCD_MARGIN) / glyph_width;
    int length = strnlen(text, max_text);
    const char *newline = memchr(text, '\n', length);
    if (newline != NULL) {
        length = newline - text;
    }
    for (int begin = 0; begin < 7 * scale; begin += LCD_STRIP_ROWS) {
        int rows = 7 * scale - begin;
        if (rows > LCD_STRIP_ROWS) {
            rows = LCD_STRIP_ROWS;
        }
        memset(display_strip, 0, rows * LCD_WIDTH * sizeof(*display_strip));
        for (int index = 0; index < length; ++index) {
            const uint8_t *glyph = display_glyph(text[index]);
            if (glyph == NULL) {
                continue;
            }
            for (int row = 0; row < rows; ++row) {
                for (int x = 0; x < 5 * scale; ++x) {
                    if (glyph[x / scale] & (1 << ((row + begin) / scale))) {
                        int pixel = row * LCD_WIDTH + LCD_MARGIN + index * glyph_width + x;
                        display_strip[pixel] = __builtin_bswap16(color);
                    }
                }
            }
        }
        ESP_RETURN_ON_ERROR(display_region(0, top + begin, LCD_WIDTH, rows), TAG, "LCD status transfer");
    }
    return ESP_OK;
}

static esp_err_t display_volume(void)
{
    char label[16];
    snprintf(label, sizeof(label), "VOLUME %u%%", (unsigned)speaker_volume);
    ESP_RETURN_ON_ERROR(display_line(VOLUME_TOP + 10, label, 0xffff, 2), TAG, "LCD volume label");

    const int knob_x = VOLUME_LEFT + ((VOLUME_RIGHT - VOLUME_LEFT) * speaker_volume + 50) / 100;
    for (int start = VOLUME_TRACK_Y - 12; start < VOLUME_TRACK_Y + 12; start += LCD_STRIP_ROWS) {
        for (int row = 0; row < LCD_STRIP_ROWS; ++row) {
            int dy = start + row - VOLUME_TRACK_Y;
            for (int x = 0; x < LCD_WIDTH; ++x) {
                int dx = x - knob_x;
                uint16_t color = 0;
                if (dx * dx + dy * dy <= 11 * 11) {
                    color = 0xd737;
                } else if (x >= VOLUME_LEFT && x <= VOLUME_RIGHT && abs(dy) <= 3) {
                    color = x <= knob_x ? LCD_ACCENT_COLOR : 0x2947;
                }
                display_strip[row * LCD_WIDTH + x] = __builtin_bswap16(color);
            }
        }
        ESP_RETURN_ON_ERROR(display_region(0, start, LCD_WIDTH, LCD_STRIP_ROWS), TAG, "LCD volume slider");
    }
    return ESP_OK;
}

static uint16_t logo_color(float x, float y)
{
    static const char wordmark[] = "KAIROS";
    const int scale = LCD_TEXT_SCALE;
    const int text_width = (6 * (sizeof(wordmark) - 1) - 1) * scale;
    const int text_height = 7 * scale;
    const float half_width = LCD_PLATE_WIDTH / 2.0f;
    const float half_height = LCD_PLATE_HEIGHT / 2.0f;
    if (x < -half_width || x >= half_width || y < -half_height || y >= half_height) {
        return 0;
    }
    const int text_x = (int)(x + half_width) - (LCD_PLATE_WIDTH - text_width) / 2;
    const int text_y = (int)(y + half_height) - (LCD_PLATE_HEIGHT - text_height) / 2;
    if (text_x >= 0 && text_x < text_width && text_y >= 0 && text_y < text_height) {
        const int column = text_x / scale;
        const int glyph_column = column % 6;
        const uint8_t *glyph = status_font[wordmark[column / 6] - 'A'];
        if (glyph_column < 5 && (glyph[glyph_column] & (1 << (text_y / scale)))) return 0xffff;
    }
    return __builtin_bswap16(LCD_ACCENT_COLOR);
}

static esp_err_t display_logo(float pitch, float roll)
{
    /* Cast a ray from the camera through each LCD pixel and intersect the
     * rotated logo plane. Using inverse projection avoids holes in the image. */
    const float distance = 144.0f;
    const float sp = sinf(pitch);
    const float cp = cosf(pitch);
    const float sr = sinf(roll);
    const float cr = cosf(roll);
    const float nx = sr * cp;
    const float ny = -sp;
    const float nz = cr * cp;
    for (int start = 0; start < LCD_LOGO_HEIGHT; start += LCD_STRIP_ROWS) {
        for (int row = 0; row < LCD_STRIP_ROWS; ++row) {
            float sy = start + row + 0.5f - LCD_LOGO_HEIGHT / 2.0f;
            for (int col = 0; col < LCD_LOGO_WIDTH; ++col) {
                float sx = col + 0.5f - LCD_LOGO_WIDTH / 2.0f;
                float t = distance * nz / (distance * nz - nx * sx - ny * sy);
                float px = t * sx;
                float py = t * sy;
                float pz = distance * (1.0f - t);
                float u = cr * px - sr * pz;
                float v = sr * sp * px + cp * py + cr * sp * pz;
                display_strip[row * LCD_LOGO_WIDTH + col] = logo_color(u, v);
            }
        }
        ESP_RETURN_ON_ERROR(display_region(LCD_LOGO_X, LCD_LOGO_Y + start, LCD_LOGO_WIDTH, LCD_STRIP_ROWS),
                            TAG, "LCD logo transfer");
    }
    return ESP_OK;
}

static void poll_volume(void)
{
    static int touch_id = -1;
    static bool dragging;
    static int volume_at_press;
    if (touch_ok && audio_ok) {
        device_touch_t touch;
        if (device_touch_read(touch_id, &touch) == ESP_OK) {
            if (touch.pressed) {
                if (touch_id < 0) {
                    touch_id = touch.id;
                    dragging = touch.y >= VOLUME_TOP;
                    volume_at_press = speaker_volume;
                }
                if (dragging) {
                    int span = VOLUME_RIGHT - VOLUME_LEFT;
                    int position = touch.x - VOLUME_LEFT;
                    if (position < 0) position = 0;
                    if (position > span) position = span;
                    int volume = (position * 100 + span / 2) / span;
                    if (volume != speaker_volume) {
                        esp_err_t err = set_speaker_volume(volume);
                        if (err != ESP_OK) {
                            ESP_LOGW(TAG, "setting speaker volume: %s", esp_err_to_name(err));
                        }
                    }
                }
            } else if (touch_id >= 0) {
                if (dragging && speaker_volume != volume_at_press && volume_store_task != NULL) {
                    xTaskNotify(volume_store_task, speaker_volume, eSetValueWithOverwrite);
                }
                touch_id = -1;
                dragging = false;
            }
        }
    }

    static int drawn_volume = -1;
    if (audio_ok && speaker_volume != drawn_volume && display_volume() == ESP_OK) {
        drawn_volume = speaker_volume;
    }
}

static float bounded_tilt(float radians)
{
    return fmaxf(-0.42f, fminf(2.1f * radians, 0.42f));
}

static void poll_logo(int64_t now)
{
    static device_hw_attitude_t previous, rest;
    static int64_t previous_sample_at;
    static unsigned still_samples;
    static float pitch, roll, drawn_pitch, drawn_roll;
    static bool drawn;
    device_hw_attitude_t sample;
    if (attitude_ok && device_hw_attitude_read(&sample) == ESP_OK &&
        sample.acceleration_g > 0.72f && sample.acceleration_g < 1.28f) {
        if (previous_sample_at == 0) {
            rest = sample;
        }
        if (fabsf(previous.pitch - sample.pitch) < 0.02f && fabsf(previous.roll - sample.roll) < 0.02f) {
            if (still_samples < ATTITUDE_STILL_SAMPLES) still_samples++;
        } else {
            still_samples = 0;
        }
        if (still_samples == ATTITUDE_STILL_SAMPLES) {
            rest.pitch += 0.16f * (sample.pitch - rest.pitch);
            rest.roll += 0.16f * (sample.roll - rest.roll);
        }
        pitch += 0.30f * (bounded_tilt(sample.pitch - rest.pitch) - pitch);
        roll += 0.30f * (bounded_tilt(sample.roll - rest.roll) - roll);
        previous = sample;
        previous_sample_at = now;
    } else if (now - previous_sample_at > 400000) {
        pitch *= 0.7f;
        roll *= 0.7f;
    }

    if (fabsf(pitch) < 0.015f) pitch = 0;
    if (fabsf(roll) < 0.015f) roll = 0;
    if (!drawn || fabsf(pitch - drawn_pitch) >= 0.022f || fabsf(roll - drawn_roll) >= 0.022f ||
        (pitch == 0 && roll == 0 && (drawn_pitch != 0 || drawn_roll != 0))) {
        /* Landscape screen X follows sensor Y and screen Y follows -sensor X. */
        if (display_logo(-roll, pitch) == ESP_OK) {
            drawn = true;
            drawn_pitch = pitch;
            drawn_roll = roll;
        }
    }
}

void device_hw_poll_controls(void)
{
    if (!display_ok || !status_visible || xSemaphoreTake(display_lock, 0) != pdTRUE) {
        return;
    }
    static int64_t next_touch, next_attitude;
    int64_t now = esp_timer_get_time();
    if (now >= next_touch) {
        next_touch = now + TOUCH_POLL_US;
        poll_volume();
    }
    if (now >= next_attitude) {
        next_attitude = now + ATTITUDE_POLL_US;
        poll_logo(now);
    }
    xSemaphoreGive(display_lock);
}

static esp_err_t init_backlight(void)
{
    const ledc_timer_config_t timer = {
        .speed_mode = LEDC_LOW_SPEED_MODE,
        .duty_resolution = LEDC_TIMER_10_BIT,
        .timer_num = LEDC_TIMER_1,
        .freq_hz = 5000,
        .clk_cfg = LEDC_AUTO_CLK,
    };
    const ledc_channel_config_t channel = {
        .gpio_num = GPIO_NUM_42,
        .speed_mode = LEDC_LOW_SPEED_MODE,
        .channel = LEDC_CHANNEL_0,
        .intr_type = LEDC_INTR_DISABLE,
        .timer_sel = LEDC_TIMER_1,
        .duty = 0,
        .flags.output_invert = true,
    };
    ESP_RETURN_ON_ERROR(ledc_timer_config(&timer), TAG, "LCD backlight timer");
    return ledc_channel_config(&channel);
}

static esp_err_t verify_display_select(bool high)
{
    ESP_RETURN_ON_ERROR(expander_set(PCA_LCD_CS, high), TAG, "LCD select");
    const uint8_t input_register = PCA_INPUT;
    uint8_t input = 0;
    ESP_RETURN_ON_ERROR(i2c_master_transmit_receive(expander, &input_register, 1, &input, 1, 100),
                        TAG, "LCD select readback");
    ESP_RETURN_ON_FALSE(((input & PCA_LCD_CS) != 0) == high, ESP_ERR_INVALID_RESPONSE, TAG,
                        "LCD chip select did not reach %d with PCA inputs 0x%02x", high, input);
    ESP_RETURN_ON_FALSE((input & (PCA_CAMERA_POWER_DOWN | PCA_PA_ENABLE)) == PCA_CAMERA_POWER_DOWN,
                        ESP_ERR_INVALID_RESPONSE, TAG, "unsafe camera or PA at LCD startup: 0x%02x", input);
    return ESP_OK;
}

static esp_err_t display_boot_screen(void)
{
    memset(display_strip, 0, LCD_WIDTH * LCD_STRIP_ROWS * sizeof(*display_strip));
    for (int start = 0; start < LCD_HEIGHT; start += LCD_STRIP_ROWS) {
        ESP_RETURN_ON_ERROR(display_region(0, start, LCD_WIDTH, LCD_STRIP_ROWS), TAG, "LCD boot background");
    }
    ESP_RETURN_ON_ERROR(display_logo(0, 0), TAG, "LCD wordmark");
    return display_line(76, "STARTING", 0xffff, LCD_TEXT_SCALE);
}

static esp_err_t init_lcd_controller(void)
{
    ESP_RETURN_ON_ERROR(display_command(LCD_CMD_SWRESET, NULL, 0), TAG, "ST7789 reset");
    vTaskDelay(pdMS_TO_TICKS(150));
    ESP_RETURN_ON_ERROR(display_command(LCD_CMD_SLPOUT, NULL, 0), TAG, "ST7789 wake");
    vTaskDelay(pdMS_TO_TICKS(120));

    /* SZPI's 2-inch IPS panel uses BGR, high-byte-first RGB565 and inversion. */
    static const struct {
        uint8_t command;
        uint8_t count;
        uint8_t params[14];
    } setup[] = {
        {0x13, 0, {}},                                    /* NORON */
        {LCD_CMD_MADCTL, 1, {LCD_LANDSCAPE_BGR}},
        {0xb6, 2, {0x0a, 0x82}},                         /* Display function */
        {0xb0, 2, {0x00, 0xe0}},                         /* RAM control */
        {LCD_CMD_COLMOD, 1, {LCD_RGB565}},
        {0xb2, 5, {0x0c, 0x0c, 0x00, 0x33, 0x33}},       /* Porch */
        {0xb7, 1, {0x35}},                               /* Gate voltage */
        {0xbb, 1, {0x28}},                               /* VCOM */
        {0xc0, 1, {0x0c}},                               /* LCD mode */
        {0xc2, 2, {0x01, 0xff}},                         /* VDV/VRH enable */
        {0xc3, 1, {0x10}},                               /* VRH */
        {0xc4, 1, {0x20}},                               /* VDV */
        {0xc6, 1, {0x0f}},                               /* Frame rate */
        {0xd0, 2, {0xa4, 0xa1}},                         /* Power control */
        {0xe0, 14, {0xd0, 0x00, 0x02, 0x07, 0x0a, 0x28, 0x32, 0x44, 0x42, 0x06, 0x0e, 0x12, 0x14, 0x17}},
        {0xe1, 14, {0xd0, 0x00, 0x02, 0x07, 0x0a, 0x28, 0x31, 0x54, 0x47, 0x0e, 0x1c, 0x17, 0x1b, 0x1e}},
        {LCD_CMD_INVON, 0, {}},
    };
    for (size_t index = 0; index < sizeof(setup) / sizeof(setup[0]); ++index) {
        ESP_RETURN_ON_ERROR(display_command(setup[index].command, setup[index].params, setup[index].count),
                            TAG, "ST7789 configuration");
    }
    vTaskDelay(pdMS_TO_TICKS(120));
    ESP_RETURN_ON_ERROR(display_command(LCD_CMD_DISPON, NULL, 0), TAG, "ST7789 on");
    vTaskDelay(pdMS_TO_TICKS(20));
    return ESP_OK;
}

static esp_err_t init_display(void)
{
    const spi_bus_config_t spi = {
        .sclk_io_num = GPIO_NUM_41, .mosi_io_num = GPIO_NUM_40, .miso_io_num = GPIO_NUM_NC,
        .quadwp_io_num = GPIO_NUM_NC, .quadhd_io_num = GPIO_NUM_NC,
        .max_transfer_sz = LCD_WIDTH * LCD_STRIP_ROWS * sizeof(*display_strip),
    };
    const spi_device_interface_config_t device = {
        .clock_speed_hz = LCD_SPI_CLOCK_HZ, .mode = 3,
        .spics_io_num = GPIO_NUM_NC, .queue_size = 1,
        .flags = SPI_DEVICE_HALFDUPLEX,
    };
    const gpio_config_t dc = {
        .pin_bit_mask = 1ULL << GPIO_NUM_39, .mode = GPIO_MODE_OUTPUT,
    };
    display_lock = xSemaphoreCreateMutex();
    display_strip = heap_caps_malloc(LCD_WIDTH * LCD_STRIP_ROWS * sizeof(*display_strip),
                                     MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA);
    if (display_lock == NULL || display_strip == NULL) {
        return ESP_ERR_NO_MEM;
    }
    ESP_RETURN_ON_ERROR(init_backlight(), TAG, "LCD backlight GPIO42");
    ESP_RETURN_ON_ERROR(gpio_config(&dc), TAG, "LCD data/command GPIO39");
    ESP_RETURN_ON_ERROR(spi_bus_initialize(SPI3_HOST, &spi, SPI_DMA_CH_AUTO), TAG, "LCD SPI");
    ESP_RETURN_ON_ERROR(spi_bus_add_device(SPI3_HOST, &device, &lcd_spi), TAG, "LCD SPI port");
    /* SZPI PCA9557 IO0 selects ST7789. IO2 is DVP_PWDN only. Keep it high
     * while programming the LCD and illuminating the standby indicator. */
    ESP_RETURN_ON_ERROR(verify_display_select(false), TAG, "ST7789 chip select low");
    ESP_RETURN_ON_ERROR(verify_display_select(true), TAG, "ST7789 chip select idle");
    ESP_LOGI(TAG, "PCA9557 LCD CS responds low and high");
    ESP_RETURN_ON_ERROR(init_lcd_controller(), TAG, "ST7789 initialize");
    ESP_RETURN_ON_ERROR(display_boot_screen(), TAG, "LCD boot screen");
    ESP_RETURN_ON_ERROR(ledc_set_duty(LEDC_LOW_SPEED_MODE, LEDC_CHANNEL_0, LCD_BACKLIGHT_DUTY),
                        TAG, "LCD backlight duty");
    ESP_RETURN_ON_ERROR(ledc_update_duty(LEDC_LOW_SPEED_MODE, LEDC_CHANNEL_0), TAG, "LCD backlight on");
    vTaskDelay(1);
    ESP_RETURN_ON_FALSE(ledc_get_duty(LEDC_LOW_SPEED_MODE, LEDC_CHANNEL_0) == LCD_BACKLIGHT_DUTY,
                        ESP_ERR_INVALID_RESPONSE, TAG, "LCD backlight duty readback");
    ESP_LOGI(TAG, "LCD boot screen transferred, SPI mode 3 %d Hz, GPIO42 PWM duty %u/1023 (active low)",
             LCD_SPI_CLOCK_HZ, (unsigned)ledc_get_duty(LEDC_LOW_SPEED_MODE, LEDC_CHANNEL_0));
    return ESP_OK;
}

esp_err_t device_hw_display(const char *status)
{
    if (!display_ok) {
        return ESP_ERR_INVALID_STATE;
    }
    if (status == NULL) {
        return ESP_ERR_INVALID_ARG;
    }
    if (xSemaphoreTake(display_lock, 0) != pdTRUE) {
        return ESP_ERR_TIMEOUT;
    }
    const char *newline = strchr(status, '\n');
    const char *line = newline == NULL ? status : newline + 1;
    esp_err_t err = ESP_OK;
    for (int row = 0; row < 2 && err == ESP_OK; ++row) {
        err = display_line(76 + row * 52, line, 0xffff, LCD_TEXT_SCALE);
        newline = strchr(line, '\n');
        line = newline == NULL ? "" : newline + 1;
    }
    if (err == ESP_OK) status_visible = true;
    else atomic_store(&display_ok, false);
    xSemaphoreGive(display_lock);
    return err;
}

bool device_hw_audio_ready(void) { return audio_ok; }
bool device_hw_camera_ready(void) { return camera_ok; }
bool device_hw_display_ready(void) { return display_ok; }

esp_err_t device_hw_init(void)
{
    ESP_RETURN_ON_ERROR(init_control_bus(), TAG, "board control bus");
    esp_err_t audio = init_audio();
    audio_ok = audio == ESP_OK;
    esp_err_t camera = init_camera();
    camera_ok = camera == ESP_OK;
    /* Repeat the safe write even after failed camera probe or standby I/O.
     * Do not start a usable session if the board cannot be put in standby. */
    esp_err_t standby = ESP_ERR_INVALID_STATE;
    for (unsigned i = 0; i < 3 && standby != ESP_OK; ++i) {
        standby = expander_set(PCA_LCD_CS, true);
        if (standby != ESP_OK) vTaskDelay(1);
    }
    ESP_RETURN_ON_ERROR(standby, TAG, "board standby");
    esp_err_t display = init_display();
    if (display != ESP_OK) {
        expander_set(PCA_LCD_CS, true);
        ESP_LOGE(TAG, "LCD unavailable; local activation blocked");
    }
    display_ok = display == ESP_OK;
    if (display_ok) {
        esp_err_t touch = device_touch_init(board_bus);
        esp_err_t attitude = device_attitude_init(board_bus);
        touch_ok = touch == ESP_OK;
        attitude_ok = attitude == ESP_OK;
        ESP_LOGI(TAG, "status controls FT6336=%s QMI8658=%s volume=%u",
                 esp_err_to_name(touch), esp_err_to_name(attitude), (unsigned)speaker_volume);
        /* NVS can access flash with caches disabled, so its task stack must be internal. */
        if (touch_ok && audio_ok &&
            xTaskCreateWithCaps(store_volume, "kairos-volume", 3072, NULL, 3, &volume_store_task,
                                MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT) != pdPASS) {
            ESP_LOGW(TAG, "speaker volume persistence task could not start");
        }
    }
    ESP_LOGI(TAG, "hardware audio=%s camera=%s display=%s", esp_err_to_name(audio),
             esp_err_to_name(camera), esp_err_to_name(display));
    return display;
}

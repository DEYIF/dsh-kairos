#include "kairos_http.h"

#include <string.h>
#include <stdio.h>
#include <stdlib.h>
#include <math.h>

#include "esp_camera.h"
#include "driver/i2c_master.h"
#include "esp_event.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/event_groups.h"
#include "freertos/task.h"

#include "esp32_s3_szp.h"

#if __has_include("kairos_secrets.h")
#include "kairos_secrets.h"
#endif

#ifndef KAIROS_WIFI_SSID
#error "Create main/kairos_secrets.h from kairos_secrets.h.example"
#endif
#ifndef KAIROS_WIFI_PASSWORD
#error "Create main/kairos_secrets.h from kairos_secrets.h.example"
#endif

static const char *TAG = "kairos_http";
static httpd_handle_t s_server;
static EventGroupHandle_t s_wifi_events;
#define WIFI_CONNECTED_BIT BIT0

static esp_err_t health_handler(httpd_req_t *req)
{
    const char *body = "{\"ok\":true,\"device\":\"lckfb-szpi\",\"camera\":true}";
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_sendstr(req, body);
}

static esp_err_t snapshot_handler(httpd_req_t *req)
{
    camera_fb_t *fb = esp_camera_fb_get();
    if (fb == NULL) {
        httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "camera capture failed");
        return ESP_FAIL;
    }
    if (fb->format != PIXFORMAT_RGB565) {
        esp_camera_fb_return(fb);
        httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "unexpected pixel format");
        return ESP_FAIL;
    }
    size_t pixels = (size_t)fb->width * fb->height;
    size_t row = ((size_t)fb->width * 3 + 3) & ~3u;
    size_t image = row * fb->height;
    size_t total = 54 + image;
    uint8_t *bmp = malloc(total);
    if (bmp == NULL) {
        esp_camera_fb_return(fb);
        httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "out of memory");
        return ESP_FAIL;
    }
    memset(bmp, 0, 54);
    bmp[0] = 'B'; bmp[1] = 'M';
    uint32_t v32 = (uint32_t)total; memcpy(bmp + 2, &v32, 4);
    v32 = 54; memcpy(bmp + 10, &v32, 4);
    v32 = 40; memcpy(bmp + 14, &v32, 4);
    v32 = fb->width; memcpy(bmp + 18, &v32, 4);
    v32 = fb->height; memcpy(bmp + 22, &v32, 4);
    uint16_t v16 = 1; memcpy(bmp + 26, &v16, 2);
    v16 = 24; memcpy(bmp + 28, &v16, 2);
    v32 = (uint32_t)image; memcpy(bmp + 34, &v32, 4);
    uint8_t *dst = bmp + 54;
    const uint8_t *src = fb->buf;
    for (size_t y = 0; y < fb->height; y++) {
        const uint8_t *s = src + (fb->height - 1 - y) * fb->width * 2;
        for (size_t x = 0; x < fb->width; x++) {
            uint16_t p = ((uint16_t)s[x * 2] << 8) | s[x * 2 + 1];
            dst[x * 3 + 0] = (uint8_t)((p & 0x1f) << 3);
            dst[x * 3 + 1] = (uint8_t)(((p >> 5) & 0x3f) << 2);
            dst[x * 3 + 2] = (uint8_t)(((p >> 11) & 0x1f) << 3);
        }
        dst += row;
    }
    esp_err_t err = httpd_resp_set_type(req, "image/bmp");
    if (err == ESP_OK) err = httpd_resp_send(req, (const char *)bmp, total);
    free(bmp);
    esp_camera_fb_return(fb);
    (void)pixels;
    return err;
}

static esp_err_t tone_handler(httpd_req_t *req)
{
    const int rate = 16000;
    const int samples = rate * 3;
    int16_t *pcm = malloc(samples * sizeof(int16_t));
    if (!pcm) { httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "oom"); return ESP_FAIL; }
    for (int i = 0; i < samples; i++) {
        pcm[i] = (int16_t)(16000.0 * sin(2.0 * M_PI * 440.0 * i / rate));
    }
    bsp_codec_volume_set(90, NULL);
    bsp_codec_mute_set(false);
    bsp_codec_set_fs(rate, 16, I2S_SLOT_MODE_MONO);
    size_t written = 0;
    esp_err_t err = bsp_i2s_write(pcm, samples * sizeof(int16_t), &written, 1000);
    free(pcm);
    if (err != ESP_OK) { httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "audio write failed"); return ESP_FAIL; }
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_sendstr(req, "{\"ok\":true}");
}

static esp_err_t audio_handler(httpd_req_t *req)
{
    if (req->content_len <= 0 || req->content_len > 1024 * 1024) {
        httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "bad audio length");
        return ESP_FAIL;
    }
    uint8_t *buf = malloc(req->content_len);
    if (!buf) { httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "oom"); return ESP_FAIL; }
    int received = 0;
    while (received < req->content_len) {
        int n = httpd_req_recv(req, (char *)buf + received, req->content_len - received);
        if (n <= 0) break;
        received += n;
    }
    if (received <= 0) { free(buf); httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "recv failed"); return ESP_FAIL; }
    bsp_codec_volume_set(90, NULL);
    bsp_codec_mute_set(false);
    bsp_codec_set_fs(16000, 16, I2S_SLOT_MODE_MONO);
    size_t written = 0;
    esp_err_t err = bsp_i2s_write(buf, received, &written, 1000);
    ESP_LOGI(TAG, "audio request=%d received=%d written=%d err=%s", req->content_len, received, (int)written, esp_err_to_name(err));
    free(buf);
    if (err != ESP_OK) { httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "audio write failed"); return ESP_FAIL; }
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_sendstr(req, "{\"ok\":true}");
}
static esp_err_t record_handler(httpd_req_t *req)
{
    const int rate = 16000;
    const int seconds = 5;
    const size_t pcm_bytes = (size_t)rate * 2 * seconds;
    const size_t total = 44 + pcm_bytes;
    uint8_t *wav = calloc(1, total);
    if (!wav) { httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "oom"); return ESP_FAIL; }
    memcpy(wav, "RIFF", 4);
    uint32_t v32 = (uint32_t)(total - 8); memcpy(wav + 4, &v32, 4);
    memcpy(wav + 8, "WAVEfmt ", 8);
    v32 = 16; memcpy(wav + 16, &v32, 4);
    uint16_t v16 = 1; memcpy(wav + 20, &v16, 2);
    v16 = 1; memcpy(wav + 22, &v16, 2);
    v32 = rate; memcpy(wav + 24, &v32, 4);
    v32 = rate * 2; memcpy(wav + 28, &v32, 4);
    v16 = 2; memcpy(wav + 32, &v16, 2);
    v16 = 16; memcpy(wav + 34, &v16, 2);
    memcpy(wav + 36, "data", 4);
    v32 = (uint32_t)pcm_bytes; memcpy(wav + 40, &v32, 4);
    bsp_codec_set_fs(rate, 16, I2S_SLOT_MODE_MONO);
    size_t done = 0;
    while (done < pcm_bytes) {
        size_t chunk = pcm_bytes - done;
        if (chunk > 8192) chunk = 8192;
        size_t got = 0;
        esp_err_t err = bsp_i2s_read(wav + 44 + done, chunk, &got, 1000);
        if (err != ESP_OK || got == 0) {
            free(wav);
            httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "audio read failed");
            return ESP_FAIL;
        }
        done += got;
    }
    esp_err_t err = httpd_resp_set_type(req, "audio/wav");
    if (err == ESP_OK) err = httpd_resp_send(req, (const char *)wav, total);
    free(wav);
    return err;
}

static const httpd_uri_t kairos_routes[] = {
    { .uri = "/health", .method = HTTP_GET, .handler = health_handler },
    { .uri = "/snapshot", .method = HTTP_GET, .handler = snapshot_handler },
    { .uri = "/tone", .method = HTTP_GET, .handler = tone_handler },
    { .uri = "/record", .method = HTTP_GET, .handler = record_handler },
    { .uri = "/audio", .method = HTTP_POST, .handler = audio_handler },
};

static void start_camera(void)
{
    camera_config_t config = {0};
    config.pin_d0 = 16;
    config.pin_d1 = 18;
    config.pin_d2 = 8;
    config.pin_d3 = 17;
    config.pin_d4 = 15;
    config.pin_d5 = 6;
    config.pin_d6 = 4;
    config.pin_d7 = 9;
    config.pin_xclk = 5;
    config.pin_pclk = 7;
    config.pin_vsync = 3;
    config.pin_href = 46;
    config.pin_sccb_sda = -1;
    config.pin_sccb_scl = 2;
    config.sccb_i2c_port = 0;
    config.pin_pwdn = -1;
    config.pin_reset = -1;
    config.xclk_freq_hz = 24000000;
    config.pixel_format = PIXFORMAT_RGB565;
    config.frame_size = FRAMESIZE_QVGA;
    
    config.fb_count = 2;
    config.fb_location = CAMERA_FB_IN_PSRAM;
    config.grab_mode = CAMERA_GRAB_WHEN_EMPTY;
    esp_err_t err = esp_camera_init(&config);
    if (err != ESP_OK) ESP_LOGE(TAG, "camera init failed: 0x%x", err);
    else ESP_LOGI(TAG, "camera init ok");
}

static void start_http(void)
{
    httpd_config_t config = HTTPD_DEFAULT_CONFIG();
    config.server_port = 8080;
    config.lru_purge_enable = true;
    if (httpd_start(&s_server, &config) != ESP_OK) {
        ESP_LOGE(TAG, "http server start failed");
        return;
    }
    for (size_t i = 0; i < sizeof(kairos_routes) / sizeof(kairos_routes[0]); i++) {
        httpd_register_uri_handler(s_server, &kairos_routes[i]);
    }
    ESP_LOGI(TAG, "HTTP ready on :8080");
}

static void wifi_event_handler(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    if (base == WIFI_EVENT && id == WIFI_EVENT_STA_START) {
        esp_wifi_connect();
    } else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) {
        esp_wifi_connect();
    } else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
        ip_event_got_ip_t *event = (ip_event_got_ip_t *)data;
        ESP_LOGI(TAG, "got ip " IPSTR, IP2STR(&event->ip_info.ip));
        xEventGroupSetBits(s_wifi_events, WIFI_CONNECTED_BIT);
    }
}

static void start_wifi(void)
{
    s_wifi_events = xEventGroupCreate();
    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());
    esp_netif_create_default_wifi_sta();

    wifi_init_config_t init = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&init));
    ESP_ERROR_CHECK(esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, wifi_event_handler, NULL));
    ESP_ERROR_CHECK(esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, wifi_event_handler, NULL));

    wifi_config_t wifi = { 0 };
    strncpy((char *)wifi.sta.ssid, KAIROS_WIFI_SSID, sizeof(wifi.sta.ssid) - 1);
    strncpy((char *)wifi.sta.password, KAIROS_WIFI_PASSWORD, sizeof(wifi.sta.password) - 1);
    wifi.sta.threshold.authmode = WIFI_AUTH_WPA2_PSK;
    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
    ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_STA, &wifi));
    ESP_ERROR_CHECK(esp_wifi_start());
}

static i2c_master_bus_handle_t s_bus;
static i2c_master_dev_handle_t s_pca;

static void init_i2c_bus(void)
{
    i2c_master_bus_config_t cfg = {
        .i2c_port = 0,
        .sda_io_num = 1,
        .scl_io_num = 2,
        .clk_source = I2C_CLK_SRC_DEFAULT,
        .glitch_ignore_cnt = 7,
        .flags.enable_internal_pullup = true,
    };
    ESP_ERROR_CHECK(i2c_new_master_bus(&cfg, &s_bus));
    g_kairos_i2c_bus = s_bus;
    i2c_device_config_t dev = {
        .dev_addr_length = I2C_ADDR_BIT_LEN_7,
        .device_address = 0x19,
        .scl_speed_hz = 100000,
    };
    ESP_ERROR_CHECK(i2c_master_bus_add_device(s_bus, &dev, &s_pca));
}

static void pca_write(uint8_t reg, uint8_t value)
{
    uint8_t buf[2] = {reg, value};
    esp_err_t err = i2c_master_transmit(s_pca, buf, sizeof(buf), 1000);
    if (err != ESP_OK) ESP_LOGE(TAG, "pca write %02x failed: %s", reg, esp_err_to_name(err));
}

static void init_pca(void)
{
    pca_write(0x01, 0x03);  // PA on, camera out of power-down, LCD CS high
    pca_write(0x03, 0xF8);  // bits 0..2 output
}
void kairos_http_start(void)
{
    init_i2c_bus();
    init_pca();
    start_wifi();
    xEventGroupWaitBits(s_wifi_events, WIFI_CONNECTED_BIT, pdFALSE, pdTRUE, pdMS_TO_TICKS(20000));
    ESP_LOGE(TAG, "stage camera");
    start_camera();
    ESP_LOGE(TAG, "stage codec");
    ESP_ERROR_CHECK(bsp_codec_init());
    start_http();
}


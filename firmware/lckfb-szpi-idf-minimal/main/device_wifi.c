#include "device_wifi.h"

#include <ctype.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "esp_event.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/event_groups.h"
#include "freertos/idf_additions.h"
#include "freertos/task.h"
#include "nvs.h"

#if __has_include("kairos_secrets.h")
#include "kairos_secrets.h"
#endif

#define WIFI_NVS_NAMESPACE "kairos_wifi"
#define WIFI_MAX_STORED 4
#define WIFI_MAX_CANDIDATES (WIFI_MAX_STORED + 1)
#define WIFI_PORTAL_SSID "Kairos-Setup"
#define WIFI_CONNECT_TIMEOUT_MS 8000
#define WIFI_RETRY_MIN_MS 1000
#define WIFI_RETRY_MAX_MS 8000
#define WIFI_SCAN_MAX_APS 12

#define BIT_GOT_IP BIT0
#define BIT_DISCONNECTED BIT1

static const char *TAG = "kairos-wifi";

struct wifi_credential {
    char ssid[33];
    char password[65];
};

static EventGroupHandle_t wifi_events;
static TaskHandle_t wifi_task_handle;
static httpd_handle_t portal_server;
static device_wifi_connected_cb_t connected_cb;
static device_wifi_disconnected_cb_t disconnected_cb;

static atomic_bool portal_active;
static atomic_bool portal_start_req;
static atomic_bool portal_stop_req;
static atomic_bool credentials_updated;
static atomic_bool sta_connected;

static void notify_wifi_task(void)
{
    if (wifi_task_handle) xTaskNotifyGive(wifi_task_handle);
}

static size_t load_nvs_credentials(struct wifi_credential *out, size_t max_count, bool *unprovisioned)
{
    nvs_handle_t nvs;
    esp_err_t err = nvs_open(WIFI_NVS_NAMESPACE, NVS_READONLY, &nvs);
    if (unprovisioned) *unprovisioned = err == ESP_ERR_NVS_NOT_FOUND;
    if (err != ESP_OK) return 0;
    uint8_t count = 0;
    err = nvs_get_u8(nvs, "count", &count);
    if (unprovisioned) *unprovisioned = err == ESP_ERR_NVS_NOT_FOUND || (err == ESP_OK && count == 0);
    if (err != ESP_OK) count = 0;
    if (count > WIFI_MAX_STORED) count = WIFI_MAX_STORED;
    size_t loaded = 0;
    for (uint8_t i = 0; i < count && loaded < max_count; ++i) {
        char skey[16], pkey[16];
        snprintf(skey, sizeof(skey), "ssid%u", (unsigned)i);
        snprintf(pkey, sizeof(pkey), "pass%u", (unsigned)i);
        struct wifi_credential entry = {0};
        size_t slen = sizeof(entry.ssid);
        size_t plen = sizeof(entry.password);
        if (nvs_get_str(nvs, skey, entry.ssid, &slen) == ESP_OK && entry.ssid[0] &&
            nvs_get_str(nvs, pkey, entry.password, &plen) == ESP_OK) {
            out[loaded++] = entry;
        }
    }
    nvs_close(nvs);
    return loaded;
}

static esp_err_t save_nvs_credential(const char *ssid, const char *password)
{
    if (!ssid || !ssid[0]) return ESP_ERR_INVALID_ARG;
    struct wifi_credential list[WIFI_MAX_STORED] = {0};
    size_t existing = load_nvs_credentials(list, WIFI_MAX_STORED, NULL);

    struct wifi_credential next[WIFI_MAX_STORED] = {0};
    strncpy(next[0].ssid, ssid, sizeof(next[0].ssid) - 1);
    if (password) strncpy(next[0].password, password, sizeof(next[0].password) - 1);
    size_t out_count = 1;
    for (size_t i = 0; i < existing && out_count < WIFI_MAX_STORED; ++i) {
        if (strcmp(list[i].ssid, next[0].ssid) != 0) {
            next[out_count++] = list[i];
        }
    }

    nvs_handle_t nvs;
    esp_err_t err = nvs_open(WIFI_NVS_NAMESPACE, NVS_READWRITE, &nvs);
    if (err != ESP_OK) return err;
    err = nvs_set_u8(nvs, "count", (uint8_t)out_count);
    for (size_t i = 0; i < out_count && err == ESP_OK; ++i) {
        char skey[16], pkey[16];
        snprintf(skey, sizeof(skey), "ssid%u", (unsigned)i);
        snprintf(pkey, sizeof(pkey), "pass%u", (unsigned)i);
        err = nvs_set_str(nvs, skey, next[i].ssid);
        if (err == ESP_OK) err = nvs_set_str(nvs, pkey, next[i].password);
    }
    if (err == ESP_OK) err = nvs_commit(nvs);
    nvs_close(nvs);
    return err;
}

static size_t build_candidate_list(struct wifi_credential *out, size_t max_count, bool *unprovisioned)
{
    size_t count = load_nvs_credentials(out, max_count, unprovisioned);
#ifdef KAIROS_WIFI_SSID
    if (KAIROS_WIFI_SSID[0] && strcmp(KAIROS_WIFI_SSID, "your-ssid") != 0 && count < max_count) {
        bool dup = false;
        for (size_t i = 0; i < count; ++i) {
            if (strcmp(out[i].ssid, KAIROS_WIFI_SSID) == 0) {
                dup = true;
                break;
            }
        }
        if (!dup) {
            memset(&out[count], 0, sizeof(out[count]));
            strncpy(out[count].ssid, KAIROS_WIFI_SSID, sizeof(out[count].ssid) - 1);
#ifdef KAIROS_WIFI_PASSWORD
            strncpy(out[count].password, KAIROS_WIFI_PASSWORD, sizeof(out[count].password) - 1);
#endif
            count++;
        }
    }
#endif
    return count;
}

static void wifi_event_handler(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    (void)arg;
    (void)data;
    if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) {
        atomic_store(&sta_connected, false);
        xEventGroupClearBits(wifi_events, BIT_GOT_IP);
        xEventGroupSetBits(wifi_events, BIT_DISCONNECTED);
        notify_wifi_task();
    } else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
        ESP_LOGI(TAG, "station ready");
        atomic_store(&sta_connected, true);
        xEventGroupClearBits(wifi_events, BIT_DISCONNECTED);
        xEventGroupSetBits(wifi_events, BIT_GOT_IP);
        notify_wifi_task();
    }
}

static void url_decode(char *dst, size_t dst_size, const char *src, size_t src_len)
{
    size_t di = 0;
    for (size_t si = 0; si < src_len && di + 1 < dst_size; ++si) {
        if (src[si] == '+') {
            dst[di++] = ' ';
        } else if (src[si] == '%' && si + 2 < src_len &&
                   isxdigit((unsigned char)src[si + 1]) &&
                   isxdigit((unsigned char)src[si + 2])) {
            char hex[3] = { src[si + 1], src[si + 2], '\0' };
            dst[di++] = (char)strtol(hex, NULL, 16);
            si += 2;
        } else {
            dst[di++] = src[si];
        }
    }
    dst[di] = '\0';
}

static void html_escape(char *dst, size_t dst_size, const char *src)
{
    size_t di = 0;
    for (size_t si = 0; src[si] && di + 7 < dst_size; ++si) {
        switch (src[si]) {
        case '&': memcpy(dst + di, "&amp;", 5); di += 5; break;
        case '<': memcpy(dst + di, "&lt;", 4); di += 4; break;
        case '>': memcpy(dst + di, "&gt;", 4); di += 4; break;
        case '"': memcpy(dst + di, "&quot;", 6); di += 6; break;
        case '\'': memcpy(dst + di, "&#39;", 5); di += 5; break;
        default: dst[di++] = src[si]; break;
        }
    }
    dst[di] = '\0';
}

static esp_err_t portal_root_handler(httpd_req_t *req)
{
    wifi_ap_record_t *aps = calloc(WIFI_SCAN_MAX_APS, sizeof(wifi_ap_record_t));
    uint16_t ap_count = 0;
    if (aps) {
        wifi_scan_config_t scan = { .show_hidden = false };
        if (esp_wifi_scan_start(&scan, true) == ESP_OK) {
            uint16_t limit = WIFI_SCAN_MAX_APS;
            if (esp_wifi_scan_get_ap_records(&limit, aps) == ESP_OK) ap_count = limit;
            else esp_wifi_clear_ap_list();
        }
    }

    char *html = malloc(4096);
    if (!html) {
        free(aps);
        httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "oom");
        return ESP_FAIL;
    }

    size_t used = (size_t)snprintf(
        html, 4096,
        "<!doctype html><html><head><meta charset='utf-8'>"
        "<meta name='viewport' content='width=device-width,initial-scale=1'>"
        "<title>Kairos Wi-Fi Setup</title>"
        "<style>body{font-family:system-ui,sans-serif;max-width:440px;margin:24px auto;padding:0 16px;"
        "background:#f6f5f1;color:#201e19}h1{font-size:22px}label{display:block;margin:12px 0 4px;font-weight:600}"
        "input,button{width:100%%;box-sizing:border-box;padding:10px;border-radius:8px;border:1px solid #ccc;font-size:15px}"
        "button{margin-top:16px;background:#544015;color:#fff;border:0;font-weight:600;cursor:pointer}"
        ".aps{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0 12px}"
        ".ap{width:auto;margin:0;padding:6px 10px;background:#fff;color:#201e19;border:1px solid #ccc;font-size:13px}"
        "</style></head><body><h1>Kairos Wi-Fi 配网</h1>"
        "<p>选择或输入 2.4GHz Wi-Fi / 手机热点，保存后设备将自动连接。</p>");

    if (aps && ap_count > 0 && used < 3500) {
        used += (size_t)snprintf(html + used, 4096 - used, "<div class='aps'>");
        for (uint16_t i = 0; i < ap_count && used < 3400; ++i) {
            if (!aps[i].ssid[0]) continue;
            char escaped[128];
            html_escape(escaped, sizeof(escaped), (const char *)aps[i].ssid);
            used += (size_t)snprintf(
                html + used, 4096 - used,
                "<button type='button' class='ap' onclick=\"document.getElementById('s').value=this.dataset.s\" "
                "data-s='%s'>%s (%d)</button>",
                escaped, escaped, (int)aps[i].rssi);
        }
        used += (size_t)snprintf(html + used, 4096 - used, "</div>");
    }
    free(aps);

    snprintf(
        html + used, 4096 - used,
        "<form method='post' action='/connect'>"
        "<label for='s'>Wi-Fi 名称 (SSID)</label>"
        "<input id='s' name='ssid' maxlength='32' required autocomplete='off'>"
        "<label for='p'>密码（无密码留空）</label>"
        "<input id='p' name='password' type='password' maxlength='64'>"
        "<button type='submit'>保存并连接</button></form></body></html>");

    httpd_resp_set_type(req, "text/html; charset=utf-8");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    esp_err_t err = httpd_resp_sendstr(req, html);
    free(html);
    return err;
}

static esp_err_t portal_connect_handler(httpd_req_t *req)
{
    if (req->content_len <= 0 || req->content_len > 512) {
        httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "invalid form");
        return ESP_FAIL;
    }
    char body[513] = {0};
    int received = 0;
    while (received < req->content_len) {
        int n = httpd_req_recv(req, body + received, req->content_len - received);
        if (n <= 0) break;
        received += n;
    }
    if (received != req->content_len) {
        httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "read failed");
        return ESP_FAIL;
    }
    body[received] = '\0';

    char ssid[33] = {0};
    char password[65] = {0};
    char *cursor = body;
    while (cursor && *cursor) {
        char *amp = strchr(cursor, '&');
        size_t pair_len = amp ? (size_t)(amp - cursor) : strlen(cursor);
        char *eq = memchr(cursor, '=', pair_len);
        if (eq) {
            size_t klen = (size_t)(eq - cursor);
            const char *val = eq + 1;
            size_t vlen = pair_len - klen - 1;
            if (klen == 4 && memcmp(cursor, "ssid", 4) == 0) {
                url_decode(ssid, sizeof(ssid), val, vlen);
            } else if (klen == 8 && memcmp(cursor, "password", 8) == 0) {
                url_decode(password, sizeof(password), val, vlen);
            }
        }
        cursor = amp ? amp + 1 : NULL;
    }

    if (!ssid[0]) {
        httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "missing ssid");
        return ESP_FAIL;
    }

    esp_err_t saved = save_nvs_credential(ssid, password);
    if (saved != ESP_OK) {
        ESP_LOGE(TAG, "saving wifi credential failed: %s", esp_err_to_name(saved));
        httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "save failed");
        return ESP_FAIL;
    }

    char escaped[128];
    html_escape(escaped, sizeof(escaped), ssid);
    char resp[512];
    snprintf(resp, sizeof(resp),
             "<!doctype html><html><head><meta charset='utf-8'>"
             "<meta name='viewport' content='width=device-width,initial-scale=1'>"
             "<title>已保存</title></head><body style='font-family:system-ui,sans-serif;max-width:420px;margin:32px auto'>"
             "<h2>已保存 Wi-Fi：%s</h2><p>正在退出配网热点并尝试连接，请稍候查看设备屏幕状态。</p></body></html>",
             escaped);
    httpd_resp_set_type(req, "text/html; charset=utf-8");
    httpd_resp_sendstr(req, resp);

    atomic_store(&credentials_updated, true);
    atomic_store(&portal_stop_req, true);
    notify_wifi_task();
    return ESP_OK;
}

static esp_err_t portal_redirect_handler(httpd_req_t *req)
{
    httpd_resp_set_status(req, "302 Found");
    httpd_resp_set_hdr(req, "Location", "http://192.168.4.1/");
    return httpd_resp_sendstr(req, "");
}

static esp_err_t portal_404_handler(httpd_req_t *req, httpd_err_code_t err)
{
    (void)err;
    return portal_redirect_handler(req);
}

static esp_err_t start_portal_server(void)
{
    if (portal_server) return ESP_OK;
    httpd_config_t config = HTTPD_DEFAULT_CONFIG();
    config.lru_purge_enable = true;
    config.stack_size = 8192;
    config.max_uri_handlers = 8;
    esp_err_t err = httpd_start(&portal_server, &config);
    if (err != ESP_OK) return err;

    static const httpd_uri_t routes[] = {
        { .uri = "/", .method = HTTP_GET, .handler = portal_root_handler },
        { .uri = "/connect", .method = HTTP_POST, .handler = portal_connect_handler },
        { .uri = "/generate_204", .method = HTTP_GET, .handler = portal_redirect_handler },
        { .uri = "/hotspot-detect.html", .method = HTTP_GET, .handler = portal_redirect_handler },
        { .uri = "/connecttest.txt", .method = HTTP_GET, .handler = portal_redirect_handler },
        { .uri = "/ncsi.txt", .method = HTTP_GET, .handler = portal_redirect_handler },
    };
    for (size_t i = 0; i < sizeof(routes) / sizeof(routes[0]); ++i) {
        httpd_register_uri_handler(portal_server, &routes[i]);
    }
    httpd_register_err_handler(portal_server, HTTPD_404_NOT_FOUND, portal_404_handler);
    return ESP_OK;
}

static void stop_portal_server(void)
{
    if (portal_server) {
        httpd_stop(portal_server);
        portal_server = NULL;
    }
}

static void enter_portal_mode(void)
{
    ESP_LOGI(TAG, "starting Wi-Fi setup portal (%s)", WIFI_PORTAL_SSID);
    /* The manager already closed any active session before entering setup. */
    atomic_store(&sta_connected, false);
    esp_wifi_disconnect();

    wifi_config_t ap = {
        .ap = {
            .ssid = WIFI_PORTAL_SSID,
            .ssid_len = sizeof(WIFI_PORTAL_SSID) - 1,
            .channel = 1,
            .max_connection = 2,
            .authmode = WIFI_AUTH_OPEN,
        },
    };
    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_APSTA));
    ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_AP, &ap));
    if (start_portal_server() == ESP_OK) {
        atomic_store(&portal_active, true);
    } else {
        ESP_LOGE(TAG, "portal HTTP server failed to start");
        ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
    }
}

static void leave_portal_mode(void)
{
    stop_portal_server();
    atomic_store(&portal_active, false);
    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
    ESP_LOGI(TAG, "left Wi-Fi setup portal");
}

static void sort_candidates_by_scan(struct wifi_credential *candidates, size_t count)
{
    if (count <= 1) return;
    wifi_scan_config_t scan = { .show_hidden = false };
    uint16_t ap_count = WIFI_SCAN_MAX_APS;
    wifi_ap_record_t *aps = calloc(WIFI_SCAN_MAX_APS, sizeof(wifi_ap_record_t));
    if (!aps) return;
    if (esp_wifi_scan_start(&scan, true) != ESP_OK) {
        free(aps);
        return;
    }
    if (esp_wifi_scan_get_ap_records(&ap_count, aps) != ESP_OK) {
        esp_wifi_clear_ap_list();
        free(aps);
        return;
    }

    int8_t best_rssi[WIFI_MAX_CANDIDATES];
    for (size_t i = 0; i < count; ++i) {
        best_rssi[i] = -127;
        for (uint16_t j = 0; j < ap_count; ++j) {
            if (strcmp(candidates[i].ssid, (const char *)aps[j].ssid) == 0 && aps[j].rssi > best_rssi[i]) {
                best_rssi[i] = aps[j].rssi;
            }
        }
    }
    free(aps);

    for (size_t i = 0; i + 1 < count; ++i) {
        for (size_t j = i + 1; j < count; ++j) {
            if (best_rssi[j] > best_rssi[i]) {
                int8_t tmp_r = best_rssi[i];
                best_rssi[i] = best_rssi[j];
                best_rssi[j] = tmp_r;
                struct wifi_credential tmp_c = candidates[i];
                candidates[i] = candidates[j];
                candidates[j] = tmp_c;
            }
        }
    }
}

static bool try_connect_candidate(const struct wifi_credential *cred)
{
    wifi_config_t cfg = {0};
    /* ESP-IDF accepts the full 32-byte SSID and 64-byte hexadecimal PSK. */
    memcpy(cfg.sta.ssid, cred->ssid, sizeof(cfg.sta.ssid));
    memcpy(cfg.sta.password, cred->password, sizeof(cfg.sta.password));
    cfg.sta.threshold.authmode = cred->password[0] ? WIFI_AUTH_WPA2_PSK : WIFI_AUTH_OPEN;

    xEventGroupClearBits(wifi_events, BIT_GOT_IP | BIT_DISCONNECTED);
    ESP_LOGI(TAG, "connecting to saved network");
    if (esp_wifi_set_config(WIFI_IF_STA, &cfg) != ESP_OK) return false;
    if (esp_wifi_connect() != ESP_OK) return false;

    TickType_t deadline = xTaskGetTickCount() + pdMS_TO_TICKS(WIFI_CONNECT_TIMEOUT_MS);
    while ((int32_t)(deadline - xTaskGetTickCount()) > 0) {
        if (atomic_load(&portal_start_req)) return false;
        EventBits_t bits = xEventGroupWaitBits(wifi_events, BIT_GOT_IP | BIT_DISCONNECTED,
                                               pdFALSE, pdFALSE, pdMS_TO_TICKS(250));
        if (bits & BIT_GOT_IP) {
            if (esp_wifi_set_ps(WIFI_PS_NONE) != ESP_OK) ESP_LOGW(TAG, "could not disable power save");
            return atomic_load(&sta_connected);
        }
        if (bits & BIT_DISCONNECTED) {
            return false;
        }
    }
    esp_wifi_disconnect();
    return false;
}

static void wait_for_retry(unsigned delay_ms)
{
    /* A failed association also notifies this task. Ignore stale notifications
     * without making a long-press setup request wait through the backoff. */
    TickType_t start = xTaskGetTickCount();
    TickType_t delay = pdMS_TO_TICKS(delay_ms);
    while (!atomic_load(&portal_start_req)) {
        TickType_t elapsed = xTaskGetTickCount() - start;
        if (elapsed >= delay) break;
        ulTaskNotifyTake(pdTRUE, delay - elapsed);
    }
}

static void wifi_manager_task(void *arg)
{
    (void)arg;
    unsigned retry_ms = WIFI_RETRY_MIN_MS;

    while (true) {
        if (atomic_exchange(&portal_start_req, false)) {
            if (!atomic_load(&portal_active)) enter_portal_mode();
            retry_ms = WIFI_RETRY_MIN_MS;
        }

        if (atomic_load(&portal_active)) {
            if (atomic_exchange(&portal_stop_req, false)) {
                if (atomic_exchange(&credentials_updated, false)) {
                    vTaskDelay(pdMS_TO_TICKS(800));
                }
                leave_portal_mode();
                retry_ms = WIFI_RETRY_MIN_MS;
                continue;
            }
            ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(250));
            continue;
        }

        struct wifi_credential candidates[WIFI_MAX_CANDIDATES] = {0};
        bool unprovisioned = false;
        size_t count = build_candidate_list(candidates, WIFI_MAX_CANDIDATES, &unprovisioned);
        /* A network outage or NVS read error must never open the setup AP. */
        if (!count && unprovisioned) {
            enter_portal_mode();
            if (atomic_load(&portal_active)) continue;
        }

        sort_candidates_by_scan(candidates, count);
        bool joined = false;
        for (size_t i = 0; i < count; ++i) {
            if (atomic_load(&portal_start_req)) break;
            if (try_connect_candidate(&candidates[i])) {
                joined = true;
                retry_ms = WIFI_RETRY_MIN_MS;
                if (i != 0) save_nvs_credential(candidates[i].ssid, candidates[i].password);
                if (connected_cb) connected_cb();
                break;
            }
        }

        if (!joined) {
            if (!atomic_load(&portal_start_req)) {
                ESP_LOGW(TAG, "station unavailable, retry in %u ms", retry_ms);
                wait_for_retry(retry_ms);
                if (retry_ms < WIFI_RETRY_MAX_MS) retry_ms *= 2;
            }
            continue;
        }

        while (atomic_load(&sta_connected) && !atomic_load(&portal_start_req)) {
            ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(500));
        }

        if (disconnected_cb) disconnected_cb();
        wait_for_retry(WIFI_RETRY_MIN_MS);
    }
}

esp_err_t device_wifi_start(device_wifi_connected_cb_t on_connected,
                            device_wifi_disconnected_cb_t on_disconnected)
{
    connected_cb = on_connected;
    disconnected_cb = on_disconnected;
    wifi_events = xEventGroupCreate();
    if (!wifi_events) return ESP_ERR_NO_MEM;

    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());
    if (!esp_netif_create_default_wifi_sta() || !esp_netif_create_default_wifi_ap()) {
        return ESP_ERR_NO_MEM;
    }

    wifi_init_config_t init = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&init));
    ESP_ERROR_CHECK(esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, wifi_event_handler, NULL));
    ESP_ERROR_CHECK(esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, wifi_event_handler, NULL));
    ESP_ERROR_CHECK(esp_wifi_set_storage(WIFI_STORAGE_RAM));
    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
    ESP_ERROR_CHECK(esp_wifi_start());

    /* NVS flash writes happen inside this task, so its stack must stay in internal RAM. */
    if (xTaskCreateWithCaps(wifi_manager_task, "kairos-wifi", 6144, NULL, 4, &wifi_task_handle,
                            MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT) != pdPASS) {
        return ESP_ERR_NO_MEM;
    }
    return ESP_OK;
}

void device_wifi_start_portal(void)
{
    atomic_store(&portal_stop_req, false);
    atomic_store(&portal_start_req, true);
    notify_wifi_task();
}

void device_wifi_stop_portal(void)
{
    atomic_store(&portal_stop_req, true);
    notify_wifi_task();
}

bool device_wifi_portal_active(void)
{
    return atomic_load(&portal_active);
}

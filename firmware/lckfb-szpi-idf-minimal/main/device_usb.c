#include "device_usb.h"

#include <stdatomic.h>
#include "driver/usb_serial_jtag.h"
#include "esp_heap_caps.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

#if !CONFIG_ESP_CONSOLE_UART_DEFAULT || !CONFIG_ESP_CONSOLE_SECONDARY_NONE || CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG_ENABLED
#error "KDU6 requires the UART console with USB console output disabled"
#endif

static device_usb_callbacks_t callbacks;
static SemaphoreHandle_t writer;
static device_usb_parser_t *parser;
static uint8_t *tx;
static uint8_t peer[KDU_ID_BYTES];
static atomic_uint last_beat_ms, epoch;
static atomic_bool connected, tx_failed;

static uint32_t now_ms(void)
{
    return (uint32_t)(esp_timer_get_time() / 1000);
}

bool device_usb_alive(void)
{
    if (!atomic_load(&connected) || atomic_load(&tx_failed)) return false;
    uint32_t last = atomic_load(&last_beat_ms);
    return now_ms() - last < KDU_HEARTBEAT_MS;
}

bool device_usb_send(unsigned kind, const uint8_t *data, size_t size)
{
    unsigned session = atomic_load(&epoch);
    if (!data || !device_usb_alive() || xSemaphoreTake(writer, pdMS_TO_TICKS(100)) != pdTRUE) return false;
    bool ok = false;
    if (session == atomic_load(&epoch) && device_usb_alive() &&
        (kind != KDU_BINARY || callbacks.media_enabled()) && device_usb_header(tx, kind, size)) {
        memcpy(tx + KDU_HEADER, data, size);
        size_t used = 0;
        const size_t total = KDU_HEADER + size;
        const uint32_t start = now_ms();
        /* The USB Serial/JTAG ring accepts a write in full or returns zero.
         * Keep normal video, control and audio packets in a single write.
         * Only large legacy snapshots require multiple ring reservations. */
        while (used < total && now_ms() - start < 200 && session == atomic_load(&epoch) &&
               device_usb_alive() && (kind != KDU_BINARY || callbacks.media_enabled())) {
            size_t count = total - used;
            if (count > 2048) count = 2048;
            int n = usb_serial_jtag_write_bytes(tx + used, count, pdMS_TO_TICKS(10));
            if (n < 0 || (size_t)n > count) break;
            if (n) used += n;
            else vTaskDelay(1);
        }
        ok = used == total;
        if (!ok && session == atomic_load(&epoch)) atomic_store(&tx_failed, true);
    }
    xSemaphoreGive(writer);
    return ok;
}

static void disconnect(void)
{
    if (!atomic_exchange(&connected, false)) return;
    atomic_fetch_add(&epoch, 1);
    parser->used = 0;
    callbacks.disconnected();
}

static void receive_packet(unsigned kind, const uint8_t *payload, size_t length)
{
    if (kind == KDU_HEARTBEAT) {
        if (!device_usb_hex_id(payload, length)) return;
        bool changed = !device_usb_alive() || memcmp(peer, payload, KDU_ID_BYTES) != 0;
        if (changed) {
            disconnect();
            memcpy(peer, payload, KDU_ID_BYTES);
            atomic_store(&tx_failed, false);
            atomic_fetch_add(&epoch, 1);
        }
        atomic_store(&last_beat_ms, now_ms());
        atomic_store(&connected, true);
        if (!device_usb_send(KDU_PONG, payload, length) || (changed && !callbacks.hello())) disconnect();
    } else if (device_usb_alive()) {
        if (kind == KDU_TEXT) callbacks.command(payload, length);
        else if (kind == KDU_BINARY && callbacks.media_enabled()) callbacks.media(payload, length);
    }
}

static void usb_reader(void *arg)
{
    (void)arg;
    uint8_t buffer[512];
    while (true) {
        if (!device_usb_alive()) disconnect();
        int n = usb_serial_jtag_read_bytes(buffer, sizeof(buffer), pdMS_TO_TICKS(20));
        for (int i = 0; i < n; ++i) {
            size_t length = device_usb_consume(parser, buffer[i], now_ms());
            if (length) receive_packet(parser->bytes[4], parser->bytes + KDU_HEADER, length);
        }
    }
}

esp_err_t device_usb_start(device_usb_callbacks_t handlers)
{
    callbacks = handlers;
    writer = xSemaphoreCreateMutex();
    tx = heap_caps_malloc(KDU_HEADER + UINT16_MAX, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    parser = heap_caps_calloc(1, sizeof(*parser), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!writer || !tx || !parser) return ESP_ERR_NO_MEM;
    usb_serial_jtag_driver_config_t config = {.rx_buffer_size = 16384, .tx_buffer_size = 4096};
    esp_err_t err = usb_serial_jtag_driver_install(&config);
    if (err != ESP_OK) return err;
    if (xTaskCreateWithCaps(usb_reader, "kairos-usb", 16384, NULL, 6, NULL,
                            MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) != pdPASS) return ESP_ERR_NO_MEM;
    return ESP_OK;
}

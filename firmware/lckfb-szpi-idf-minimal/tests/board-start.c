/* Run with board-start.py. The GPIO transition logic and init sequence
 * come directly from device_hw.c, not from this fake board. */
#include <assert.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

typedef int esp_err_t;
enum { ESP_OK, ESP_ERR_INVALID_STATE, ESP_ERR_INVALID_RESPONSE, ESP_ERR_NO_MEM, ESP_ERR_TIMEOUT, ESP_ERR_INVALID_ARG };
enum { BOARD_I2C, PIXFORMAT_RGB565, FRAMESIZE_QVGA, CAMERA_FB_IN_PSRAM, CAMERA_GRAB_LATEST,
       GPIO_NUM_41, GPIO_NUM_40, GPIO_NUM_NC, GPIO_NUM_39, GPIO_MODE_OUTPUT, SPI_DEVICE_HALFDUPLEX,
       LCD_SPI_CLOCK_HZ, LCD_BACKLIGHT_DUTY = 900, LCD_WIDTH = 320, LCD_STRIP_ROWS = 8 };
typedef struct {
    int pin_d0, pin_d1, pin_d2, pin_d3, pin_d4, pin_d5, pin_d6, pin_d7, pin_xclk, pin_pclk,
        pin_vsync, pin_href, pin_sccb_sda, pin_sccb_scl, sccb_i2c_port, pin_pwdn, pin_reset,
        xclk_freq_hz, pixel_format, frame_size, fb_count, fb_location, grab_mode;
} camera_config_t;
typedef struct { int sclk_io_num, mosi_io_num, miso_io_num, quadwp_io_num, quadhd_io_num, max_transfer_sz; } spi_bus_config_t;
typedef struct { int clock_speed_hz, mode, spics_io_num, queue_size, flags; } spi_device_interface_config_t;
typedef struct { uint64_t pin_bit_mask; int mode; } gpio_config_t;
static uint16_t strip[320 * 8], *display_strip;
static void *camera_lock, *display_lock;
static uint8_t expander_output, pins;
static bool audio_ok, camera_ok, touch_ok, attitude_ok;
static atomic_bool privacy_block = true, display_ok, online, autonomous;
static unsigned probe_count, painted, writes, tx;
static enum { OK, CAMERA_FAILED, CS_STUCK, PWDN_STUCK, PA_STUCK, SPI_FAILED, SCREEN_FAILED, BACKLIGHT_FAILED,
              DUTY_STUCK, STANDBY_NACK } fault;
#define pdTRUE 1
#define pdPASS 1
#define ESP_RETURN_ON_ERROR(expr, ...) do { int err_ = (expr); if (err_) return err_; } while (0)
#define ESP_RETURN_ON_FALSE(test, err, ...) do { if (!(test)) return (err); } while (0)
#define ESP_LOGI(...) ((void)0)
#define ESP_LOGW(...) ((void)0)
#define ESP_LOGE(...) ((void)0)
#define xSemaphoreTake(...) pdTRUE
#define xSemaphoreGive(...) ((void)0)
#define xSemaphoreCreateMutex() ((void *)strip)
#define heap_caps_malloc(...) strip
#define xTaskCreateWithCaps(...) pdPASS
#define vTaskDelay(...) ((void)0)
#define init_audio() ESP_OK
#define device_touch_init(...) ESP_OK
#define device_attitude_init(...) ESP_OK
#define init_backlight() ESP_OK
#define gpio_config(gpio) ((void)(gpio), ESP_OK)
#define spi_bus_initialize(bus, spi, flags) ((void)(spi), fault == SPI_FAILED ? ESP_ERR_NO_MEM : ESP_OK)
#define spi_bus_add_device(bus, dev, handle) ((void)(dev), ESP_OK)
#define init_lcd_controller() ESP_OK
#define display_boot_screen() (++painted, fault == SCREEN_FAILED ? ESP_ERR_TIMEOUT : ESP_OK)
#define ledc_set_duty(...) ESP_OK
#define ledc_update_duty(...) (fault == BACKLIGHT_FAILED ? ESP_ERR_TIMEOUT : ESP_OK)
#define ledc_get_duty(...) (fault == DUTY_STUCK ? 0 : LCD_BACKLIGHT_DUTY)
#define init_control_bus() (pins = expander_output = 5, ESP_OK)
#define i2c_master_transmit_receive(a,b,c,out,e,f) ((void)(b), *(out) = read_pins(), ESP_OK)
#define esp_websocket_client_send_bin(a,b,c,d) ((void)(b), (void)(d), ++tx, (int)(c))
#define pdMS_TO_TICKS(t) (t)
#if !V4
static atomic_uint capture_epoch;
static bool status_visible, fail_redraw;
#define display_line(row, line, color, scale) ((void)(row), (void)(line), fail_redraw ? ESP_ERR_TIMEOUT : ESP_OK)
#define xTaskNotifyGive(...) ((void)0)
#define device_hw_set_privacy(value) atomic_store(&privacy_block, (value))
#define device_hw_display_ready() atomic_load(&display_ok)
#if KAIROS_USB_SERIAL
static bool heartbeat;
#define device_usb_alive() heartbeat
#define device_usb_send(kind, data, len) ((void)(data), (void)(len), heartbeat && display_ok && online && autonomous && ++tx)
#else
static atomic_uint connection;
static unsigned stops;
static void local_stop(void)
{
    ++stops;
    autonomous = false;
    privacy_block = true;
}
#endif
#endif

static uint8_t read_pins(void)
{
    switch (fault) {
        case PWDN_STUCK: return pins & ~4;
        case PA_STUCK: return pins | 2;
        case CS_STUCK: return pins | 1;
        default: return pins;
    }
}

static esp_err_t expander_write(int reg, uint8_t value)
{
    assert(reg == 1 && !(value & 2));
    if (!(value & 4)) assert(!probe_count);
    if (fault == STANDBY_NACK && probe_count && writes == 1) {
        ++writes;
        return ESP_ERR_TIMEOUT;
    }
    pins = value;
    ++writes;
    return ESP_OK;
}

static esp_err_t esp_camera_init(const camera_config_t *config)
{
    assert(pins == 1 && config->fb_count == 2);
    ++probe_count;
    return fault == CAMERA_FAILED ? ESP_ERR_INVALID_RESPONSE : ESP_OK;
}

#include "board-routines.h"

int main(void)
{
    uint8_t packet[] = {9, 0, 0, 0, 1, 0};
    for (int scenario = OK; scenario <= STANDBY_NACK; ++scenario) {
        fault = scenario;
        probe_count = writes = painted = tx = 0;
        autonomous = display_ok = camera_ok = false;
        privacy_block = online = true;
        (void)device_hw_init();
        assert(probe_count == 1 && pins == 5 && privacy_block);
#if V4
        assert(!display_ok && camera_ok && !painted);
        autonomous = true;
        assert(send_bytes_timeout(packet, sizeof(packet), 1200) && tx == 1);
        puts("v4 reproduced: GC0308 ready, LCD skipped before first paint, missing media interlock");
        break;
#else
        assert(camera_ok == (fault != CAMERA_FAILED && fault != STANDBY_NACK));
        assert(expander_set(PCA_CAMERA_POWER_DOWN, false) == ESP_ERR_INVALID_STATE);
        assert(expander_set(PCA_PA_ENABLE, true) == ESP_ERR_INVALID_STATE);
#if KAIROS_USB_SERIAL
        heartbeat = false;
        start_local_capture();
        assert(!autonomous && privacy_block);
        heartbeat = true;
#endif
        online = false;
        start_local_capture();
        assert(!autonomous && privacy_block);
        online = true;
        start_local_capture();
        if (scenario <= CAMERA_FAILED || fault == STANDBY_NACK) {
            assert(display_ok && painted == 1 && autonomous && !privacy_block);
            assert(send_bytes_timeout(packet, sizeof(packet), 1200) && tx == 1);
#if !KAIROS_USB_SERIAL
            unsigned prior = connection;
            wifi_session_lost();
            wifi_session_lost();
            assert(!online && !autonomous && privacy_block && stops == prior + 1 && connection == prior + 1);
            online = true;
            assert(!send_bytes_timeout(packet, sizeof(packet), 1200) && tx == 1);
            start_local_capture();
            assert(autonomous && !privacy_block);
#endif
            fail_redraw = false;
            assert(device_hw_display("KAIROS\nMIC ON") == ESP_OK && status_visible && display_ok);
            fail_redraw = true;
            assert(device_hw_display("KAIROS\nPLAYING") != ESP_OK && !display_ok);
            assert(!send_bytes_timeout(packet, sizeof(packet), 1200) && tx == 1);
        } else {
            assert(!display_ok && !autonomous && privacy_block);
            autonomous = true; /* Stale flag cannot bypass the independent TX guard. */
            assert(!send_bytes_timeout(packet, sizeof(packet), 1200) && !tx);
        }
#endif
    }
    if (!V4) puts("board init, camera standby, chip select, display failures and media interlocks passed");
    return 0;
}

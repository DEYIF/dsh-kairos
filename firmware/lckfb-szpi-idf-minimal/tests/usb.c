#include "device_usb_frame.h"
#include <assert.h>
#include <stdatomic.h>
#include <stdio.h>

typedef int SemaphoreHandle_t;
#define pdTRUE 1
#define pdMS_TO_TICKS(ticks) (ticks)
static bool busy, enabled, stalled;
static uint32_t clock_ms;
static unsigned opens, closes, commands, media, limit = UINT16_MAX;
static uint8_t sent[UINT16_MAX + KDU_HEADER + 100];
static size_t count;
static int64_t esp_timer_get_time(void) { return (int64_t)clock_ms * 1000; }
static void vTaskDelay(unsigned t) { clock_ms += t * 10; }

static int xSemaphoreTake(int lock, unsigned timeout)
{
    assert(lock && timeout);
    if (busy) return 0;
    busy = true;
    return 1;
}

static void xSemaphoreGive(int lock)
{
    assert(lock && busy);
    busy = false;
}

static int usb_serial_jtag_write_bytes(const uint8_t *bytes, size_t n, unsigned timeout)
{
    assert(busy && timeout && n <= 2048);
    if (stalled) return 0;
    if (n > limit) n = limit;
    assert(count + n <= sizeof(sent));
    memcpy(sent + count, bytes, n);
    count += n;
    return n;
}

#include "usb-routines.h"

static bool hello(void) { ++opens; return true; }
static void offline(void) { ++closes; enabled = false; }
static bool authorized(void) { return enabled; }
static void command(const uint8_t *data, size_t n) { assert(data && n == 2); ++commands; }
static void audio(const uint8_t *data, size_t n) { assert(data && n == 8192); ++media; }

static void feed(const uint8_t *bytes, size_t size)
{
    for (size_t i = 0; i < size; ++i) {
        size_t n = device_usb_consume(parser, bytes[i], clock_ms);
        if (n) receive_packet(parser->bytes[4], parser->bytes + KDU_HEADER, n);
    }
}

int main(void)
{
    static device_usb_parser_t rx;
    static uint8_t storage[UINT16_MAX + KDU_HEADER], payload[UINT16_MAX];
    static uint8_t frame[8199] = {'K','D','U','6',2,32,0};
    uint8_t text[] = {'K','D','U','6',1,0,2,'{','}'};
    uint8_t heartbeat[] = "KDU6\3\0\0200123456789abcdef";
    uint8_t junk[] = "ROM boot\nKKDU6\2\x20\x01";
    callbacks = (device_usb_callbacks_t){hello, offline, command, audio, authorized};
    parser = &rx;
    tx = storage;
    writer = 1;
    feed(text, sizeof(text));
    feed(junk, sizeof(junk) - 1);
    heartbeat[7] = 'x';
    feed(heartbeat, sizeof(heartbeat) - 1);
    assert(!device_usb_alive() && !commands && !opens && !count);
    heartbeat[7] = 'A';
    limit = 3; /* fake short writes */
    feed(heartbeat, sizeof(heartbeat) - 1);
    assert(opens == 1 && !closes && count == 23 && device_usb_alive());
    assert(!memcmp(sent, "KDU6\4\0\020", 7) && !memcmp(sent + 7, heartbeat + 7, 16));
    feed(heartbeat, sizeof(heartbeat) - 1);
    assert(opens == 1 && count == 46);
    feed(text, sizeof(text));
    assert(commands == 1);
    feed(frame, sizeof(frame));
    assert(!media && !device_usb_send(KDU_BINARY, payload, 1));
    enabled = true;
    feed(frame, sizeof(frame));
    assert(media == 1);
    count = 0;
    limit = 127;
    assert(device_usb_send(KDU_BINARY, payload, UINT16_MAX));
    assert(count == 65542 && !memcmp(sent, "KDU6\2\xff\xff", 7));
    assert(!device_usb_send(KDU_BINARY, payload, 65536));
    assert(!device_usb_send(KDU_BINARY, payload, 0));
    busy = true;
    assert(!device_usb_send(KDU_BINARY, payload, 1));
    busy = false;
    count = 0;
    heartbeat[8] = 'C';
    feed(heartbeat, sizeof(heartbeat) - 1);
    assert(!enabled && opens == 2 && closes == 1);
    feed(text, 6);
    clock_ms += 301;
    feed(text, sizeof(text));
    assert(commands == 2);
    clock_ms = 2499;
    assert(device_usb_alive());
    clock_ms = 2500;
    assert(!device_usb_alive());
    disconnect();
    assert(!enabled && closes == 2);
    clock_ms = UINT32_MAX - 500;
    feed(heartbeat, sizeof(heartbeat) - 1);
    clock_ms = 1;
    assert(device_usb_alive() && opens == 3 && !enabled);
    enabled = true;
    stalled = true;
    assert(!device_usb_send(KDU_BINARY, payload, 256));
    assert(!device_usb_alive() && !busy);
    disconnect();
    assert(!enabled && closes == 3);
    puts("KDU6 framing, boot noise, RX/TX bounds, heartbeat rollover, short writes, stalls and OFF passed");
    return 0;
}

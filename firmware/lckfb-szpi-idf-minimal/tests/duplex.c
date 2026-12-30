/* Host regression: cc -std=c11 -Wall -Wextra -Werror -I main tests/duplex.c -o build/duplex-test */
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "device_media.h"
#include "device_button.h"
#include "device_voice_gate.h"
#include "device_rtc_play.h"

static void test_start_and_switch(void)
{
    device_voice_gate_t gate = {0};
    const size_t frame = 512, min = 16000 * 96 / 1000;
    /* A clean near-end VAD signal is accepted from the first playback frame. */
    assert(!device_voice_gate_update(&gate, 17, true, frame, 490000, min));
    assert(device_voice_should_duck(&gate, 17, 0));
    assert(!device_voice_gate_update(&gate, 17, true, frame, 490000, min));
    assert(device_voice_gate_update(&gate, 17, true, frame, 490000, min));
    assert(!device_voice_should_duck(&gate, 17, 31));
    assert(!device_voice_gate_update(&gate, 18, true, frame, 160000, min));
    assert(gate.frames == 1 && gate.samples == frame && gate.peak_mean_square == 160000);
    assert(!device_voice_should_duck(&gate, 17, 0));
    assert(!device_voice_gate_update(&gate, 18, false, frame, 0, min));
    assert(!device_voice_should_duck(&gate, 18, 0));
    assert(!device_voice_gate_update(&gate, 0, true, frame, 90000, min));
    assert(device_voice_gate_update(&gate, 0, true, frame, 90000, min));
}

static void test_stream(void)
{
    assert(device_wifi_buffering(0, 0));
    assert(device_wifi_buffering(4, 59));
    assert(!device_wifi_buffering(5, 0));
    assert(!device_wifi_buffering(0, 60));
    uint8_t message[9] = {8};
    device_write_u32(message + 1, 0x0102ffff);
    device_write_u32(message + 5, 0xdeadbeef);
    uint8_t expected[] = {8, 1, 2, 255, 255, 0xde, 0xad, 0xbe, 0xef};
    assert(memcmp(message, expected, sizeof(expected)) == 0);
    assert(device_frame_interval_ms(2, 20000) == 500);
    assert(device_frame_interval_ms(2, 48000) == 1000);
    assert(device_frame_interval_ms(2, 48001) == 1001);
}

static void test_privacy_button(void)
{
    device_button_t b = {0};
    assert(device_button_update(&b, true, 30, true) == BUTTON_NONE);
    assert(device_button_update(&b, false, 39, true) == BUTTON_NONE);
    assert(device_button_update(&b, true, 43, true) == BUTTON_NONE);
    assert(device_button_update(&b, true, 63, true) == BUTTON_STOP);
    assert(device_button_update(&b, false, 73, false) == BUTTON_NONE);
    assert(device_button_update(&b, false, 104, false) == BUTTON_NONE);
    assert(device_button_update(&b, true, 4000, false) == BUTTON_NONE);
    assert(device_button_update(&b, true, 4021, false) == BUTTON_NONE);
    assert(device_button_update(&b, false, 4050, false) == BUTTON_NONE);
    assert(device_button_update(&b, false, 4070, false) == BUTTON_START);
    assert(device_button_update(&b, true, 4100, true) == BUTTON_NONE);
    assert(device_button_update(&b, true, 4120, true) == BUTTON_STOP);
    assert(device_button_update(&b, true, 7120, false) == BUTTON_PORTAL);
    assert(device_button_update(&b, false, 7150, false) == BUTTON_NONE);
    assert(device_button_update(&b, false, 7190, false) == BUTTON_NONE);
    assert(device_button_update(&b, true, UINT32_MAX - 10, true) == BUTTON_NONE);
    assert(device_button_update(&b, true, 10, true) == BUTTON_STOP);
}

static void test_echo_gate(void)
{
    assert(!device_voice_local_interrupt(true, 1100, 3400, 800, 78));
    assert(!device_voice_local_interrupt(true, 1229, 2800, 800, 88));
    assert(!device_voice_local_interrupt(false, 1100, 3400, 800, 78));
    assert(!device_voice_local_interrupt(true, 700, 3400, 860, 65));
    assert(!device_voice_local_interrupt(true, 120, 150, 0, 0));
    assert(device_voice_local_interrupt(true, 1600, 1700, 4, 0));
    assert(device_voice_local_interrupt(true, 1650, 2800, 800, 45));
    assert(device_voice_local_interrupt(false, 1100, 2100, 210, 27));
}

static void test_video_chunks(void)
{
    static uint8_t jpeg[DEVICE_VIDEO_MAX_JPEG], recovered[DEVICE_VIDEO_MAX_JPEG];
    uint8_t packet[DEVICE_VIDEO_HEADER + DEVICE_VIDEO_CHUNK];
    const size_t sizes[] = {1, 1023, 1024, 1025, 3073, 24575, 24576};
    for (size_t i = 0; i < sizeof(jpeg); ++i) jpeg[i] = (uint8_t)(i ^ (i >> 8));
    for (size_t i = 0; i < sizeof(sizes) / sizeof(sizes[0]); ++i) {
        size_t total = sizes[i], n = 0;
        memset(recovered, 0, sizeof(recovered));
        for (size_t offset = 0; offset < total;) {
            size_t written = device_video_pack(packet, sizeof(packet), 0x0123abcd, 0x4567ef89, jpeg, total, offset);
            uint8_t header[] = {10, 1, 0x23, 0xab, 0xcd, 0x45, 0x67, 0xef, 0x89};
            assert(written > DEVICE_VIDEO_HEADER && written <= 1037);
            assert(!memcmp(packet, header, sizeof(header)));
            assert((size_t)(packet[9] * 256 + packet[10]) == total);
            assert((size_t)(packet[11] * 256 + packet[12]) == offset);
            memcpy(recovered + offset, packet + DEVICE_VIDEO_HEADER, written - DEVICE_VIDEO_HEADER);
            offset += written - DEVICE_VIDEO_HEADER;
            n++;
        }
        assert(!memcmp(jpeg, recovered, total));
        assert(n == (total + 1023) / 1024);
    }
    assert(!device_video_pack(packet, 13, 1, 1, jpeg, 1, 0));
    assert(!device_video_pack(packet, sizeof(packet), 1, 1, jpeg, 24577, 0));
    assert(!device_video_pack(packet, sizeof(packet), 1, 1, jpeg, 24576, 24576));
    assert(!device_video_pack(packet, sizeof(packet), 0, 1, jpeg, 1, 0));
    assert(!device_video_pack(packet, sizeof(packet), 1, 1, NULL, 1, 0));
    assert(!device_video_pack(packet, sizeof(packet), 1, 1, jpeg, 0, 0));
    assert(device_video_next_sequence(UINT32_MAX) == 1);
}

static void test_video_priority_and_ack(void)
{
    device_video_window_t window = {0};
    assert(!device_video_arm(&window, 0, 55));
    assert(device_video_arm(&window, 8, 55));
    assert(!device_video_arm(&window, 9, 56));
    assert(!device_video_complete(&window, 7));
    assert(!device_video_expire(&window, 1554));
    assert(device_video_expire(&window, 1555));
    assert(device_video_arm(&window, 9, 1556));
    assert(!device_video_complete(&window, 8));
    assert(device_video_complete(&window, 9));
    assert(!device_video_complete(&window, 9));
    assert(device_video_arm(&window, 10, UINT32_MAX - 999));
    assert(!device_video_expire(&window, 499));
    assert(device_video_expire(&window, 500));

    assert(device_video_can_send(true, 10, UINT32_MAX - 40, 0, 0));
    assert(!device_video_can_send(false, 10, 0, 0, 0));
    assert(!device_video_can_send(true, 10, 0, 1, 0));
    assert(!device_video_can_send(true, 10, 0, 0, 1));
    assert(!device_video_can_send(true, 800, 0, 0, 0));
    assert(device_video_can_send(true, 799, 0, 0, 0));
    assert(device_wifi_video_wait(true, 42, 0, 0));
    assert(device_wifi_video_wait(true, 799, 0, 680));
    assert(!device_wifi_video_wait(true, 800, 0, 780));
    assert(!device_wifi_video_wait(true, 120, 0, 0));
    assert(!device_wifi_video_wait(false, 42, 0, 0));
    assert(device_wifi_video_wait(true, 5, UINT32_MAX - 45, UINT32_MAX - 30));
    assert(!window.pending);
}

static void test_rtc_play(void)
{
    uint32_t missing = UINT32_MAX;
    device_rtc_play_t play = { .id = 23, .next_timestamp = UINT32_MAX - 479 };
    assert(!device_rtc_packet(&play, 0, play.next_timestamp, &missing));
    assert(!device_rtc_packet(&play, 22, play.next_timestamp, &missing));
    assert(!device_rtc_packet(&play, 23, play.next_timestamp - RTC_STEP, &missing));
    assert(!device_rtc_packet(&play, 23, play.next_timestamp + 1, &missing));
    assert(!device_rtc_packet(&play, 23, play.next_timestamp + 501 * RTC_STEP, &missing));
    assert(device_rtc_packet(&play, 23, play.next_timestamp, &missing));
    assert(missing == 0 && play.next_timestamp == 480 && play.received == 1);
    assert(device_rtc_tail(&play, 50) == RTC_WAIT);
    play.expected = 2;
    play.ended_ms = UINT32_MAX - 79;
    assert(device_rtc_tail(&play, 79) == RTC_WAIT);
    assert(device_rtc_tail(&play, 80) == RTC_INCOMPLETE);
    assert(!device_rtc_packet(&play, 23, 480 + RTC_STEP, &missing));
    assert(device_rtc_packet(&play, 23, 480, &missing));
    assert(!device_rtc_packet(&play, 23, 480, &missing));
    assert(device_rtc_tail(&play, 60) == RTC_COMPLETE);
    play = (device_rtc_play_t){ .id = 24, .next_timestamp = 480 + RTC_STEP, .expected = 3 };
    assert(!device_rtc_packet(&play, 24, 480, &missing));
    assert(device_rtc_packet(&play, 24, 480 + 3 * RTC_STEP, &missing));
    assert(missing == 2 && play.damaged && play.received == 3);
    assert(device_rtc_tail(&play, 0) == RTC_INCOMPLETE);
}

int main(void)
{
    test_rtc_play();
    test_start_and_switch();
    test_stream();
    test_privacy_button();
    test_echo_gate();
    test_video_chunks();
    test_video_priority_and_ack();
    puts("duplex privacy button, echo, voice gate, stream clock, priority, JPEG, ACK and RTC playout tests passed");
    return 0;
}

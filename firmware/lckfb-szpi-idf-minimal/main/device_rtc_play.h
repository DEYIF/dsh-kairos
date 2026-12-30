#pragma once

#include <stdbool.h>
#include <stdint.h>

// All calls run on the single peer owner task. The Opus RTP clock is 48 kHz,
// independent of the hardware's 16 kHz PCM clock. One packet is always 20 ms.
enum { RTC_STEP = 960, RTC_PCM = 320, RTC_TAIL_MS = 160 };

typedef struct {
    uint32_t id;
    uint32_t next_timestamp;
    uint32_t received;
    uint32_t expected;
    uint32_t ended_ms;
    bool damaged;
} device_rtc_play_t;

typedef enum { RTC_WAIT, RTC_COMPLETE, RTC_INCOMPLETE } device_rtc_tail_t;

static inline bool device_rtc_packet(device_rtc_play_t *play, uint32_t id, uint32_t timestamp,
                                     uint32_t *missing)
{
    // A cancel, local interruption or replacement must make old RTP inert,
    // even when a new play has already been acknowledged on the data channel.
    uint32_t delta = timestamp - play->next_timestamp;
    if (!id || id != play->id || (int32_t)delta < 0 || delta % RTC_STEP != 0) return false;
    uint32_t skip = delta / RTC_STEP;
    if (skip > 500 || (play->expected && play->received + skip >= play->expected)) return false;
    *missing = skip;
    play->damaged |= skip > 0;
    play->received += skip + 1;
    play->next_timestamp = timestamp + RTC_STEP;
    return true;
}

// Ordered SCTP is independent of SRTP. Play-end may precede the final packets.
static inline device_rtc_tail_t device_rtc_tail(const device_rtc_play_t *play, uint32_t now)
{
    if (!play->expected) return RTC_WAIT;
    if (play->received < play->expected && now - play->ended_ms < RTC_TAIL_MS) return RTC_WAIT;
    return !play->damaged && play->received == play->expected ? RTC_COMPLETE : RTC_INCOMPLETE;
}

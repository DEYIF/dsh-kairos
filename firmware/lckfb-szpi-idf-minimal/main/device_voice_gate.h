#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef struct {
    uint32_t playback_id;
    unsigned frames;
    size_t samples;
    uint32_t peak_mean_square;
} device_voice_gate_t;

static inline bool device_voice_gate_update(device_voice_gate_t *gate, uint32_t playback_id,
                                            bool voiced, size_t samples, uint32_t mean_square,
                                            size_t playback_min_samples)
{
    if (!voiced || gate->playback_id != playback_id) {
        *gate = (device_voice_gate_t){.playback_id = playback_id};
    }
    if (!voiced) return false;

    gate->frames++;
    gate->samples += samples;
    if (mean_square > gate->peak_mean_square) gate->peak_mean_square = mean_square;
    return playback_id ? gate->samples >= playback_min_samples : gate->frames >= 2;
}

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

/* Duck while a near-end candidate is being confirmed. An isolated pulse
 * recovers on the next quiet frame. No fixed playback-start blind interval. */
static inline bool device_voice_should_duck(const device_voice_gate_t *gate,
                                            uint32_t playback_id, uint32_t speech_id)
{
    return playback_id && !speech_id && gate->playback_id == playback_id && gate->frames > 0;
}

/* When the websocket carries uninterrupted Opus, cloud speech-start can also
 * revoke playback. Reserve an irreversible local stop for a clear, sustained
 * near-end signal. Quiet/ambiguous audio still goes upstream on every frame. */
static inline bool device_voice_local_interrupt(bool continuous, unsigned near_rms, unsigned mic,
                                                unsigned reference, unsigned similarity)
{
    /* In continuous duplex mode, cloud semantic_vad_ec handles normal-volume barge-in.
     * Keep the irreversible local stop above cold-boot unconverged AEC echo (~1230 RMS). */
    const unsigned min_rms = continuous ? 1500 : 500;
    if (near_rms < min_rms) return false;
    /* During inter-word TTS pauses (reference < 15), no far-end audio is driving echo. */
    if (reference < 15) return mic >= min_rms;
    /* Reject pure loudspeaker echo where mic strongly correlates with reference and AEC
     * removed most of the energy. Double-talk either lowers correlation or raises post-AEC
     * near_rms relative to raw mic. */
    if (similarity >= 76 && near_rms * 5 < mic * 2) return false;
    if (similarity >= 58 && near_rms * 4 < mic) return false;
    return true;
}

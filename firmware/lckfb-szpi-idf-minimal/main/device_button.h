#pragma once

#include <stdbool.h>
#include <stdint.h>

/* Debounce using real monotonic time; a blocked UI must not consume a press
 * or turn a stalled display refresh into a long press. */
typedef struct {
    uint32_t changed_ms, pressed_ms;
    bool sampled, stable, consumed, held;
} device_button_t;

typedef enum {
    BUTTON_NONE, BUTTON_STOP, BUTTON_START, BUTTON_PORTAL
} device_button_event_t;

static inline device_button_event_t device_button_update(device_button_t *button,
                                                          bool pressed, uint32_t now, bool active)
{
    if (pressed != button->sampled) {
        button->changed_ms = now;
        button->sampled = pressed;
    }
    if (button->stable != pressed && now - button->changed_ms >= 20) {
        button->stable = pressed;
        if (pressed) {
            button->pressed_ms = now;
            button->consumed = active;
            button->held = false;
            if (active) return BUTTON_STOP;
        } else if (!button->consumed && !button->held) {
            return BUTTON_START;
        }
    }
    if (button->stable && pressed && !button->held && now - button->pressed_ms >= 3000) {
        button->held = true;
        return BUTTON_PORTAL;
    }
    return BUTTON_NONE;
}

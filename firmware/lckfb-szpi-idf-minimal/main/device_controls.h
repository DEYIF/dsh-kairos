#pragma once

#include <stdbool.h>

#include "device_hw.h"
#include "driver/i2c_master.h"

enum {
    DEVICE_PANEL_WIDTH = 320,
    DEVICE_PANEL_HEIGHT = 240,
};

typedef struct {
    int x;
    int y;
    int id;
    bool pressed;
} device_touch_t;

esp_err_t device_touch_init(i2c_master_bus_handle_t bus);
/* Pass the tracked finger's ID while dragging, or -1 for a new contact. */
esp_err_t device_touch_read(int tracked_id, device_touch_t *touch);
esp_err_t device_attitude_init(i2c_master_bus_handle_t bus);

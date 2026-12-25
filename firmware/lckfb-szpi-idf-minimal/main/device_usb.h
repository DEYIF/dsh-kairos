#pragma once

#include "device_usb_frame.h"
#include "esp_err.h"

typedef struct {
    bool (*hello)(void);
    void (*disconnected)(void);
    void (*command)(const uint8_t *data, size_t size);
    void (*media)(const uint8_t *data, size_t size);
    bool (*media_enabled)(void);
} device_usb_callbacks_t;

esp_err_t device_usb_start(device_usb_callbacks_t handlers);
bool device_usb_alive(void);
bool device_usb_send(unsigned kind, const uint8_t *data, size_t size);

#pragma once

#include <stdbool.h>
#include "esp_err.h"

typedef void (*device_wifi_connected_cb_t)(void);
typedef void (*device_wifi_disconnected_cb_t)(void);

esp_err_t device_wifi_start(device_wifi_connected_cb_t on_connected,
                            device_wifi_disconnected_cb_t on_disconnected);
void device_wifi_start_portal(void);
void device_wifi_stop_portal(void);
bool device_wifi_portal_active(void);

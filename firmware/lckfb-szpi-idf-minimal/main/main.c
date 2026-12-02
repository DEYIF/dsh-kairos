#include "nvs_flash.h"
#include "esp_log.h"
#include "device_hw.h"
#include "device_session.h"

static const char *TAG = "kairos-device";

void app_main(void)
{
    esp_err_t ret = nvs_flash_init();
    if (ret == ESP_ERR_NVS_NO_FREE_PAGES || ret == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        ESP_ERROR_CHECK(nvs_flash_erase());
        ret = nvs_flash_init();
    }
    ESP_ERROR_CHECK(ret);
    esp_err_t hardware = device_hw_init();
    if (hardware != ESP_OK) ESP_LOGE(TAG, "board init: %s", esp_err_to_name(hardware));
    ESP_ERROR_CHECK(device_session_start());
}

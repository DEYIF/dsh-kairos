#include "device_controls.h"

#include <math.h>

#include "esp_check.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

enum {
    FT6336_ADDRESS = 0x38,
    FT6336_TOUCH_COUNT = 0x02,
    FT6336_POINT_BYTES = 6,
    FT6336_MAX_POINTS = 2,
    FT6336_EVENT_RELEASE = 1,
    FT6336_EVENT_RESERVED = 3,
    QMI8658_ADDRESS = 0x6a,
    QMI8658_WHO_AM_I = 0x00,
    QMI8658_CTRL1 = 0x02,
    QMI8658_CTRL2 = 0x03,
    QMI8658_CTRL7 = 0x08,
    QMI8658_STATUS0 = 0x2e,
    QMI8658_AX_L = 0x35,
    QMI8658_RESET = 0x60,
    CONTROL_TIMEOUT_MS = 15,
};

static const char *TAG = "kairos_controls";
static i2c_master_dev_handle_t touch_device;
static i2c_master_dev_handle_t attitude_device;

static esp_err_t attach_device(i2c_master_bus_handle_t bus, uint8_t address,
                               i2c_master_dev_handle_t *device)
{
    esp_err_t err = i2c_master_probe(bus, address, CONTROL_TIMEOUT_MS);
    if (err != ESP_OK) {
        return err;
    }
    const i2c_device_config_t config = {
        .dev_addr_length = I2C_ADDR_BIT_LEN_7,
        .device_address = address,
        .scl_speed_hz = 100000,
    };
    return i2c_master_bus_add_device(bus, &config, device);
}

static esp_err_t read_regs(i2c_master_dev_handle_t device, uint8_t reg, uint8_t *data, size_t count)
{
    return i2c_master_transmit_receive(device, &reg, 1, data, count, CONTROL_TIMEOUT_MS);
}

esp_err_t device_touch_init(i2c_master_bus_handle_t bus)
{
    return attach_device(bus, FT6336_ADDRESS, &touch_device);
}

esp_err_t device_touch_read(int tracked_id, device_touch_t *touch)
{
    if (touch_device == NULL) {
        return ESP_ERR_INVALID_STATE;
    }
    uint8_t data[1 + FT6336_MAX_POINTS * FT6336_POINT_BYTES];
    esp_err_t err = read_regs(touch_device, FT6336_TOUCH_COUNT, data, sizeof(data));
    if (err != ESP_OK) {
        return err;
    }

    *touch = (device_touch_t){0};
    int count = data[0] & 0x0f;
    if (count > FT6336_MAX_POINTS) {
        return ESP_ERR_INVALID_RESPONSE;
    }
    for (int i = 0; i < count; ++i) {
        const uint8_t *point = data + 1 + i * FT6336_POINT_BYTES;
        int event = point[0] >> 6;
        int id = point[2] >> 4;
        if (event == FT6336_EVENT_RELEASE || event == FT6336_EVENT_RESERVED ||
            (tracked_id >= 0 && id != tracked_id)) {
            continue;
        }
        int raw_x = ((point[0] & 0x0f) << 8) | point[1];
        int raw_y = ((point[2] & 0x0f) << 8) | point[3];
        if (raw_x >= DEVICE_PANEL_HEIGHT || raw_y >= DEVICE_PANEL_WIDTH) {
            continue;
        }
        /* SZPI touch is portrait. Its software driver mirrors raw X before
         * exchanging axes. LCD MADCTL is configured separately. */
        *touch = (device_touch_t){
            .x = raw_y,
            .y = DEVICE_PANEL_HEIGHT - 1 - raw_x,
            .id = id,
            .pressed = true,
        };
        break;
    }
    return ESP_OK;
}

static esp_err_t write_attitude_reg(i2c_master_dev_handle_t device, uint8_t reg, uint8_t value)
{
    const uint8_t data[] = {reg, value};
    return i2c_master_transmit(device, data, sizeof(data), CONTROL_TIMEOUT_MS);
}

static esp_err_t configure_attitude(i2c_master_dev_handle_t device)
{
    uint8_t id;
    ESP_RETURN_ON_ERROR(read_regs(device, QMI8658_WHO_AM_I, &id, 1), TAG, "QMI8658 ID");
    ESP_RETURN_ON_FALSE(id == 0x05, ESP_ERR_INVALID_RESPONSE, TAG, "QMI8658 ID 0x%02x", id);
    ESP_RETURN_ON_ERROR(write_attitude_reg(device, QMI8658_RESET, 0xb0), TAG, "QMI8658 reset");
    vTaskDelay(pdMS_TO_TICKS(20) + 1);
    ESP_RETURN_ON_ERROR(write_attitude_reg(device, QMI8658_CTRL1, 0x40), TAG, "QMI8658 address increment");
    ESP_RETURN_ON_ERROR(write_attitude_reg(device, QMI8658_CTRL2, 0x17), TAG, "QMI8658 +/-4 g, 62.5 Hz");
    return write_attitude_reg(device, QMI8658_CTRL7, 0x01);  /* Accelerometer only. */
}

esp_err_t device_attitude_init(i2c_master_bus_handle_t bus)
{
    i2c_master_dev_handle_t device;
    esp_err_t err = attach_device(bus, QMI8658_ADDRESS, &device);
    if (err != ESP_OK) {
        return err;
    }
    err = configure_attitude(device);
    if (err == ESP_OK) {
        attitude_device = device;
    } else {
        i2c_master_bus_rm_device(device);
    }
    return err;
}

static float read_acceleration_g(const uint8_t *lsb)
{
    int16_t raw = (int16_t)(((uint16_t)lsb[1] << 8) | lsb[0]);
    return raw / 8192.0f;
}

esp_err_t device_hw_attitude_read(device_hw_attitude_t *attitude)
{
    if (attitude == NULL) {
        return ESP_ERR_INVALID_ARG;
    }
    if (attitude_device == NULL) {
        return ESP_ERR_INVALID_STATE;
    }
    uint8_t status;
    esp_err_t err = read_regs(attitude_device, QMI8658_STATUS0, &status, 1);
    if (err != ESP_OK) {
        return err;
    }
    if (!(status & 0x01)) {
        return ESP_ERR_NOT_FINISHED;
    }
    uint8_t data[6];
    err = read_regs(attitude_device, QMI8658_AX_L, data, sizeof(data));
    if (err != ESP_OK) {
        return err;
    }
    float x = read_acceleration_g(data);
    float y = read_acceleration_g(data + 2);
    float z = read_acceleration_g(data + 4);
    *attitude = (device_hw_attitude_t){
        .pitch = atan2f(-y, sqrtf(x * x + z * z)),
        .roll = atan2f(x, sqrtf(y * y + z * z)),
        .acceleration_g = sqrtf(x * x + y * y + z * z),
    };
    return ESP_OK;
}

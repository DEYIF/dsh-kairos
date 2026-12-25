option(KAIROS_USB_SERIAL "Use a local KDU6 USB Serial/JTAG bridge without Wi-Fi provisioning" OFF)
set(KAIROS_TRANSPORT_SOURCE "device_wifi.c")
if(KAIROS_USB_SERIAL)
    set(KAIROS_TRANSPORT_SOURCE "device_usb.c")
endif()
idf_component_register(SRCS "device_controls.c" "device_hw.c" "device_opus.c" ${KAIROS_TRANSPORT_SOURCE} "main.c" "device_session.c"
                       INCLUDE_DIRS "."
                       PRIV_REQUIRES esp_app_format esp_lcd esp_wifi esp_event esp_netif esp_http_server nvs_flash json esp_timer esp_driver_usb_serial_jtag)

target_compile_definitions(${COMPONENT_LIB} PRIVATE KAIROS_USB_SERIAL=$<BOOL:${KAIROS_USB_SERIAL}>)

option(KAIROS_DUAL_MIC "Build the two-microphone AFE comparison profile" OFF)
target_compile_definitions(${COMPONENT_LIB} PRIVATE KAIROS_DUAL_MIC=$<BOOL:${KAIROS_DUAL_MIC}>)

set(KAIROS_DEVICE_ID "lckfb-szpi" CACHE STRING "Unique board ID for this gateway")
string(LENGTH "${KAIROS_DEVICE_ID}" DEVICE_ID_LENGTH)
if(DEVICE_ID_LENGTH GREATER 48 OR NOT KAIROS_DEVICE_ID MATCHES "^[A-Za-z0-9_-]+$")
    message(FATAL_ERROR "Invalid KAIROS_DEVICE_ID")
endif()
target_compile_definitions(${COMPONENT_LIB} PRIVATE KAIROS_DEVICE_ID="${KAIROS_DEVICE_ID}")

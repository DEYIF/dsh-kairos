set(KAIROS_TRANSPORT_SOURCE "device_wifi.c")
if(KAIROS_USB_SERIAL)
    set(KAIROS_TRANSPORT_SOURCE "device_usb.c")
endif()
idf_component_register(SRCS "device_controls.c" "device_hw.c" "device_opus.c" ${KAIROS_TRANSPORT_SOURCE} "main.c" "device_session.c"
                       INCLUDE_DIRS "."
                       PRIV_REQUIRES esp_app_format esp_lcd esp_wifi esp_event esp_netif esp_http_server nvs_flash json esp_timer esp_driver_usb_serial_jtag)

# IDF scans PRIV_REQUIRES before project options are visible. The RTC build
# registers its extra components in the root CMakeLists before this link.
if(KAIROS_WEBRTC)
    target_link_libraries(${COMPONENT_LIB} PRIVATE idf::kairos_rtc)
endif()

target_compile_definitions(${COMPONENT_LIB} PRIVATE KAIROS_USB_SERIAL=$<BOOL:${KAIROS_USB_SERIAL}>)
target_compile_definitions(${COMPONENT_LIB} PRIVATE KAIROS_WEBRTC=$<BOOL:${KAIROS_WEBRTC}>)

set(KAIROS_WIFI_ENDPOINT "" CACHE STRING "Optional LAN gateway host:port for WSS /device")
if(NOT KAIROS_USB_SERIAL AND KAIROS_WIFI_ENDPOINT)
    if(NOT KAIROS_WIFI_ENDPOINT MATCHES "^[a-zA-Z0-9.-]+:([1-9][0-9]*)$" OR CMAKE_MATCH_1 GREATER 65535)
        message(FATAL_ERROR "Expected KAIROS_WIFI_ENDPOINT=host:port")
    endif()
    target_compile_definitions(${COMPONENT_LIB} PRIVATE KAIROS_WIFI_URL="wss://${KAIROS_WIFI_ENDPOINT}/device")
endif()

option(KAIROS_DUAL_MIC "Build the two-microphone AFE comparison profile" OFF)
target_compile_definitions(${COMPONENT_LIB} PRIVATE KAIROS_DUAL_MIC=$<BOOL:${KAIROS_DUAL_MIC}>)

set(KAIROS_DEVICE_ID "lckfb-szpi" CACHE STRING "Unique board ID for this gateway")
string(LENGTH "${KAIROS_DEVICE_ID}" DEVICE_ID_LENGTH)
if(DEVICE_ID_LENGTH GREATER 48 OR NOT KAIROS_DEVICE_ID MATCHES "^[A-Za-z0-9_-]+$")
    message(FATAL_ERROR "Invalid KAIROS_DEVICE_ID")
endif()
target_compile_definitions(${COMPONENT_LIB} PRIVATE KAIROS_DEVICE_ID="${KAIROS_DEVICE_ID}")

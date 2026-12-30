# For more information about build system see
# https://docs.espressif.com/projects/esp-idf/en/latest/api-guides/build-system.html
# The following five lines of boilerplate have to be in your project's
# CMakeLists in this exact order for cmake to work correctly
cmake_minimum_required(VERSION 3.16)

option(KAIROS_USB_SERIAL "Use a local KDU6 USB Serial/JTAG bridge without Wi-Fi provisioning" OFF)
option(KAIROS_WEBRTC "Use a WebRTC peer for Opus, control and camera frames" OFF)
if(KAIROS_WEBRTC)
    if(KAIROS_USB_SERIAL)
        message(FATAL_ERROR "Choose one device transport: WebRTC or USB")
    endif()
    set(rtc_dir "${CMAKE_CURRENT_LIST_DIR}/rtc_components/kairos_rtc")
    set(EXTRA_COMPONENT_DIRS "${rtc_dir}" "${rtc_dir}/.cache/components/live_peer" "${rtc_dir}/.cache/deps/mbedtls")
    if(NOT SDKCONFIG)
        set(SDKCONFIG "${CMAKE_BINARY_DIR}/sdkconfig.webrtc")
    endif()
    if(NOT SDKCONFIG_DEFAULTS)
        set(SDKCONFIG_DEFAULTS "sdkconfig.defaults;sdkconfig.wifi.defaults;sdkconfig.webrtc.defaults")
    endif()
elseif(KAIROS_USB_SERIAL)
    if(NOT SDKCONFIG)
        set(SDKCONFIG "${CMAKE_BINARY_DIR}/sdkconfig.usb")
    endif()
    if(NOT SDKCONFIG_DEFAULTS)
        set(SDKCONFIG_DEFAULTS "sdkconfig.defaults;sdkconfig.usb.defaults")
    endif()
else()
    # Keep the wireless memory profile independent of an existing USB sdkconfig.
    if(NOT SDKCONFIG)
        set(SDKCONFIG "${CMAKE_BINARY_DIR}/sdkconfig.wifi")
    endif()
    if(NOT SDKCONFIG_DEFAULTS)
        set(SDKCONFIG_DEFAULTS "sdkconfig.defaults;sdkconfig.wifi.defaults")
    endif()
endif()

include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(handheld)


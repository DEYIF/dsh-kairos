idf_component_register(SRCS "device_controls.c" "device_hw.c" "device_opus.c" "main.c" "device_session.c"
                       INCLUDE_DIRS "."
                       PRIV_REQUIRES esp_lcd esp_wifi esp_event esp_netif nvs_flash json esp_timer)

option(KAIROS_DUAL_MIC "Build the two-microphone AFE comparison profile" OFF)
target_compile_definitions(${COMPONENT_LIB} PRIVATE KAIROS_DUAL_MIC=$<BOOL:${KAIROS_DUAL_MIC}>)

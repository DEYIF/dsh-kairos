idf_component_register(SRCS "kairos_rtc.c" INCLUDE_DIRS "."
                       PRIV_REQUIRES live_peer esp_timer esp_netif)

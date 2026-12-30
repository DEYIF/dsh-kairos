#include "kairos_rtc.h"

#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/queue.h"
#include "freertos/task.h"
#include "peer.h"

#define EXTERNAL_RAM (MALLOC_CAP_8BIT | MALLOC_CAP_SPIRAM)
#define TAG "kairos-rtc"
#define OPUS_TICKS 960u
#define NEGOTIATION_US (20 * 1000 * 1000)
#define RX_BUDGET_US 1500
#define VIDEO_INTERVAL_US 3000

/* Queues own these copies until the single peer owner consumes them. */
typedef struct {
    uint32_t session;
    uint32_t epoch;
    uint32_t seq;
    bool binary;
    size_t length;
    uint8_t bytes[];
} packet_t;

typedef struct {
    PeerConnection *peer;
    uint32_t session;
    uint16_t control_sid;
    uint16_t video_sid;
    uint32_t last_seq;
    uint32_t last_epoch;
    uint32_t capture_time;
    bool retry_audio;
} connection_t;

static kairos_rtc_callbacks_t callbacks;
static TaskHandle_t owner;
static QueueHandle_t answers, control, audio, video;
/* Odd generations run a peer, even generations request idle. Successful
 * negotiation and media gates are independently invalidated on disconnect
 * and on local privacy changes. No peer library call can race a destroy. */
static atomic_uint generation, negotiated, media_epoch, tx_dropped;

static bool active(uint32_t session)
{
    return (session & 1u) && session == atomic_load(&generation);
}

bool kairos_rtc_ready(void)
{
    return active(atomic_load(&negotiated));
}

uint32_t kairos_rtc_tx_dropped(void)
{
    return atomic_load(&tx_dropped);
}

static bool enabled(const packet_t *p)
{
    return active(p->session) && p->epoch == atomic_load(&media_epoch) && callbacks.media_enabled();
}

static void drain(QueueHandle_t queue)
{
    packet_t *p;
    while (xQueueReceive(queue, &p, 0) == pdTRUE) free(p);
}

void kairos_rtc_clear_media(void)
{
    atomic_fetch_add(&media_epoch, 1);
    if (!owner) return;
    drain(audio);
    /* Control also carries ordered sense data. Epoch invalidation lets the
     * owner discard those packets without dropping pending JSON receipts. */
    drain(video);
}

bool kairos_rtc_start(void)
{
    if (!owner) return false;
    unsigned old = atomic_load(&generation);
    if ((old & 1u) || !atomic_compare_exchange_strong(&generation, &old, old + 1u)) return false;
    xTaskNotifyGive(owner);
    return true;
}

void kairos_rtc_stop(void)
{
    if (!owner) return;
    unsigned old = atomic_load(&generation);
    if (old & 1u) atomic_compare_exchange_strong(&generation, &old, old + 1u);
    xTaskNotifyGive(owner);
}

static bool enqueue(QueueHandle_t queue, uint32_t session, bool binary, const void *bytes,
                    size_t length, uint32_t seq)
{
    uint32_t epoch = atomic_load(&media_epoch);
    bool media = binary || queue == video;
    if (!bytes || !length || !active(session) || (media && !callbacks.media_enabled())) return false;
    /* Leave room for privacy changes, playback and sense.done even under
     * pressure from a burst of on-demand sensor samples. */
    if (binary && queue == control && uxQueueSpacesAvailable(control) <= 8) {
        atomic_fetch_add(&tx_dropped, 1);
        return false;
    }
    packet_t *p = heap_caps_malloc(sizeof(*p) + length, EXTERNAL_RAM);
    if (p) {
        p->session = session;
        p->epoch = epoch;
        p->binary = binary;
        p->seq = seq;
        p->length = length;
        memcpy(p->bytes, bytes, length);
        if (active(session) && (!media || enabled(p)) && xQueueSend(queue, &p, 0) == pdTRUE) {
            xTaskNotifyGive(owner);
            return true;
        }
        free(p);
    }
    if (queue != answers) atomic_fetch_add(&tx_dropped, 1);
    return false;
}

bool kairos_rtc_answer(const char *sdp, size_t length)
{
    uint32_t session = atomic_load(&generation);
    return length < 8192 && session != atomic_load(&negotiated) &&
           enqueue(answers, session, false, sdp, length, 0);
}

bool kairos_rtc_send_opus(const uint8_t *packet, size_t length, uint32_t seq)
{
    return length <= 1275 && enqueue(audio, atomic_load(&negotiated), true, packet, length, seq);
}

bool kairos_rtc_send_data(bool is_video, bool binary, const uint8_t *bytes, size_t length)
{
    /* One FIFO per reliable channel: sense.done must follow all sense bytes. */
    QueueHandle_t queue = is_video ? video : control;
    return length <= 65536 && enqueue(queue, atomic_load(&negotiated), binary, bytes, length, 0);
}

static void on_audio(uint8_t *bytes, size_t length, void *user)
{
    connection_t *c = user;
    if (active(c->session) && kairos_rtc_ready() && callbacks.media_enabled()) {
        callbacks.opus(bytes, length, peer_connection_received_timestamp(c->peer));
    }
}

static void on_data(char *bytes, size_t length, void *user, uint16_t sid)
{
    connection_t *c = user;
    if (!active(c->session) || !kairos_rtc_ready()) return;
    if (sid != c->control_sid && sid != c->video_sid) return;
    callbacks.data(sid == c->video_sid, peer_connection_received_binary(c->peer),
                   (const uint8_t *)bytes, length);
}

static void send_audio(connection_t *c)
{
    /* Retry only a datagram rejected by the local UDP queue. The peer
     * expires its retry after 20 ms. Never retry across a privacy change. */
    if (c->retry_audio) {
        c->retry_audio = false;
        if (active(c->session) && c->last_epoch == atomic_load(&media_epoch) && callbacks.media_enabled()) {
            int result = peer_connection_retry_audio(c->peer);
            if (result == 1) {
                c->retry_audio = true;
                return;
            }
            if (result < 0) atomic_fetch_add(&tx_dropped, 1);
        }
    }
    packet_t *p;
    if (xQueueReceive(audio, &p, 0) != pdTRUE) return;
    if (p->session == c->session && enabled(p)) {
        /* Preserve capture gaps, including wrap. Rebase if the application
         * restarted its sequence while this same peer was still connected. */
        uint32_t delta = p->seq - c->last_seq;
        if (!delta || delta > INT32_MAX / OPUS_TICKS) delta = 1;
        c->capture_time += delta * OPUS_TICKS;
        c->last_seq = p->seq;
        c->last_epoch = p->epoch;
        c->retry_audio = peer_connection_send_audio_at(c->peer, p->bytes, p->length,
                                                       c->capture_time) != 0;
    }
    free(p);
}

static bool send_one(connection_t *c, QueueHandle_t queue)
{
    packet_t *p;
    if (xQueueReceive(queue, &p, 0) != pdTRUE) return true;
    int result = 0;
    bool media = p->binary || queue == video;
    if (p->session == c->session && active(c->session) && (!media || enabled(p))) {
        uint16_t sid = queue == video ? c->video_sid : c->control_sid;
        result = p->binary
            ? peer_connection_send_binary_sid(c->peer, (char *)p->bytes, p->length, sid)
            : peer_connection_datachannel_send_sid(c->peer, (char *)p->bytes, p->length, sid);
        if (result) atomic_fetch_add(&tx_dropped, 1);
    }
    free(p);
    return result == 0;
}

static bool negotiate(connection_t *c)
{
    const char *offer = peer_connection_create_offer(c->peer);
    if (!offer || !active(c->session) || !callbacks.offer(offer, strlen(offer))) return false;
    bool answered = false;
    int64_t deadline = esp_timer_get_time() + NEGOTIATION_US;
    while (active(c->session) && esp_timer_get_time() < deadline) {
        packet_t *p;
        if (xQueueReceive(answers, &p, 0) == pdTRUE) {
            bool current = p->session == c->session;
            int result = current ? peer_connection_set_remote_description_n(
                c->peer, (const char *)p->bytes, p->length, SDP_TYPE_ANSWER) : 0;
            free(p);
            if (result) {
                ESP_LOGW(TAG, "Rejected remote answer");
                return false;
            }
            answered |= current;
        }
        if (peer_connection_loop(c->peer) < 0) return false;
        /* SCTP association readiness precedes channel readiness. The PC
         * opens both channels. Discover indices by label after DCEP ACK. */
        if (answered && peer_connection_get_state(c->peer) == PEER_CONNECTION_CONNECTED &&
            !peer_connection_lookup_sid(c->peer, "kairos-control", &c->control_sid) &&
            !peer_connection_lookup_sid(c->peer, "kairos-video", &c->video_sid)) {
            return active(c->session);
        }
        ulTaskNotifyTake(pdTRUE, 1);
    }
    if (active(c->session)) ESP_LOGW(TAG, "Negotiation timed out (answer=%d, state=%d)",
                                    answered, peer_connection_get_state(c->peer));
    return false;
}

static bool urgent_tx(void)
{
    return uxQueueMessagesWaiting(control) || uxQueueMessagesWaiting(audio);
}

static bool receive_burst(connection_t *c)
{
    /* SRTP and SCTP share one UDP mailbox. Drain a small burst on each
     * wakeup without deferring queued Opus, control or playback deadlines. */
    int64_t deadline = esp_timer_get_time() + RX_BUDGET_US;
    for (int i = 0; i < 3; ++i) {
        if (peer_connection_loop(c->peer) < 0 || !active(c->session)) return false;
        if (urgent_tx() || esp_timer_get_time() >= deadline) break;
    }
    return true;
}

static void run_peer(uint32_t session)
{
    connection_t c = {.session = session};
    PeerConfiguration config = {
        .audio_codec = CODEC_OPUS,
        .datachannel = DATA_CHANNEL_STRING,
        .onaudiotrack = on_audio,
        .user_data = &c,
    };
    c.peer = peer_connection_create(&config);
    if (!c.peer) {
        ESP_LOGW(TAG, "Cannot create WebRTC peer");
        return;
    }
    peer_connection_ondatachannel(c.peer, on_data, NULL, NULL);
    if (negotiate(&c)) {
        int64_t next_video_us = 0;
        atomic_store(&negotiated, session);
        if (active(session)) callbacks.opened();
        while (active(session) && receive_burst(&c)) {
            callbacks.tick();
            /* Failure to enqueue a control message would invalidate the
             * session's acknowledgements. Media loss is handled separately. */
            if (!send_one(&c, control)) {
                ESP_LOGW(TAG, "Control channel send failed, discarding pending receipts");
                break;
            }
            send_audio(&c);
            if (!c.retry_audio && !urgent_tx() && uxQueueMessagesWaiting(video) &&
                esp_timer_get_time() >= next_video_us) {
                send_one(&c, video);
                next_video_us = esp_timer_get_time() + VIDEO_INTERVAL_US;
            }
            ulTaskNotifyTake(pdTRUE, 1);
        }
        atomic_store(&negotiated, 0);
    }
    if (active(session)) {
        PeerConnectionStats stats = {0};
        peer_connection_get_stats(c.peer, &stats);
        ESP_LOGW(TAG, "Peer lost (state=%d, ice=%d, dtls_errors=%lu)",
                 peer_connection_get_state(c.peer), stats.ice_connected, (unsigned long)stats.dtls_failures);
    }
    peer_connection_destroy(c.peer);
}

static void peer_task(void *arg)
{
    (void)arg;
    bool initialized = false;
    for (;;) {
        unsigned session = atomic_load(&generation);
        if (!(session & 1u)) {
            ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
            continue;
        }
        if (!initialized) initialized = peer_init() == 0;
        if (initialized && active(session)) run_peer(session);
        drain(answers);
        drain(control);
        kairos_rtc_clear_media();
        if (atomic_compare_exchange_strong(&generation, &session, session + 1u)) callbacks.closed();
    }
}

esp_err_t kairos_rtc_init(kairos_rtc_callbacks_t handlers)
{
    if (owner) return ESP_ERR_INVALID_STATE;
    if (!handlers.offer || !handlers.opened || !handlers.closed || !handlers.media_enabled ||
        !handlers.opus || !handlers.data || !handlers.tick) return ESP_ERR_INVALID_ARG;
    callbacks = handlers;
    /* Only bounded pointer rings use ordinary heap. Payloads and the DTLS
     * owner stack use PSRAM, preserving internal memory for Wi-Fi and I2S. */
    answers = xQueueCreate(2, sizeof(packet_t *));
    control = xQueueCreate(24, sizeof(packet_t *));
    audio = xQueueCreate(6, sizeof(packet_t *));
    video = xQueueCreate(32, sizeof(packet_t *));
    if (answers && control && audio && video &&
        xTaskCreateWithCaps(peer_task, "kairos-rtc", 65536, NULL, 7, &owner, EXTERNAL_RAM) == pdPASS) {
        return ESP_OK;
    }
    if (answers) vQueueDelete(answers);
    if (control) vQueueDelete(control);
    if (audio) vQueueDelete(audio);
    if (video) vQueueDelete(video);
    return ESP_ERR_NO_MEM;
}

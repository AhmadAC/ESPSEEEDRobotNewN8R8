// main\dog_espnow.cpp
//
// ESP-NOW receiver for the smartwatch "Dog" app.
//
//   watch -> dog   DISCOVER  broadcast while the watch searches (it hops over Wi-Fi channels 1..13)
//   dog   -> watch STATUS    answer to DISCOVER, then a heartbeat 4x per second while CTRL packets arrive
//   watch -> dog   CTRL      20x per second: throttle / steer (same meaning as the car), speed, gesture
//
// The dog stays on whatever channel its Wi-Fi is on (SoftAP "ESPRobot_Config" = channel 6, or the router's channel when
// it is connected to one). The watch finds that channel by itself, so nothing has to be configured on either side.
//
// Driving:   left  = throttle + steer,  right = throttle - steer   (same mixing as the car receiver)
//            -> servo_drive(left, right): trot gait with a separate amplitude per side (see servo_animation.cpp)
//            Released / no CTRL packet for 600 ms (watch out of range, app closed) -> the dog stands and relaxes.
// Gestures:  the watch sets `gesture` for ~350 ms and bumps `gseq`; the dog runs a gesture once per new `gseq`.
//
// Sensor pins: the watch reads (PINS_GET) and changes (PINS_SET) the ultrasonic TRIG / ECHO GPIOs; SET is checked
//            here and saved to NVS. The dog answers both with PINS.
//
// Packet layout: keep in sync with dog_packet_t in the watch (Smartwatch_OS/main/robot_link.h).
#include "dog_espnow.h"
#include "servo_controller.h"
#include "audio_player.h"
#include "sensor_monitor.h"
#include "esp_now.h"
#include "esp_wifi.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/queue.h"
#include <string.h>
#include <stdlib.h>

static const char *TAG = "DOG_ESPNOW";

// ---- tuning --------------------------------------------------------------------------------------------------
#define DOG_TURN_INVERT        0       // set to 1 if LEFT turns the dog to the right
#define DOG_DEAD_PCT           8       // |left| and |right| below this = not walking
#define DOG_CTRL_TIMEOUT_MS    600     // walking and no CTRL packet for this long -> stop
#define DOG_STATUS_EVERY_MS    250
#define DOG_LINK_IDLE_MS       3000    // no CTRL for this long: stop sending heartbeats
#define DOG_VOL_STEP           10

// ---- protocol (same numbers as the watch) --------------------------------------------------------------------
#define DOG_PKT_DISCOVER   1
#define DOG_PKT_CTRL       2
#define DOG_PKT_STATUS     3

enum {
    DOG_G_NONE = 0,
    DOG_G_STAND, DOG_G_SIT, DOG_G_RELAX,
    DOG_G_CRAWL, DOG_G_LEAP, DOG_G_STEP_FWD, DOG_G_STEP_BACK,
    DOG_G_WAVE_L, DOG_G_WAVE_R, DOG_G_WAVE_BL, DOG_G_WAVE_BR,
    DOG_G_STRETCH_DOWN, DOG_G_STRETCH_BACK,
    DOG_G_BARK, DOG_G_BEEP, DOG_G_VOL_DOWN, DOG_G_VOL_UP,
    DOG_G_SENSOR_TOGGLE,
};

#define DOG_FLAG_SAFETY_LOCK   0x01    // STATUS flags
#define DOG_FLAG_SENSOR_ARMED  0x02

typedef struct __attribute__((packed)) {
    uint8_t magic[2];   // 'W','D'
    uint8_t type;       // DOG_PKT_*
    uint8_t seq;
    int8_t  throttle;   // CTRL: -100 (back) .. +100 (forward), already scaled by the speed slider
    int8_t  steer;      // CTRL: -100 (left) .. +100 (right)
    uint8_t cmd;        // CTRL: 0 stop 1 fwd 2 back 3 left 4 right (informational)
    uint8_t speed;      // CTRL: 0..100
    uint8_t gesture;    // CTRL: DOG_G_*, non-zero for ~350 ms after a button press
    uint8_t gseq;       // CTRL: changes with every new gesture press
    uint8_t chan;       // STATUS: Wi-Fi channel the dog is on
    uint8_t dist;       // STATUS: ultrasonic distance in cm, 255 = unknown
    uint8_t vol;        // STATUS: speaker volume 0..100
    uint8_t flags;      // STATUS: DOG_FLAG_*
} dog_packet_t;

// Ultrasonic sensor GPIO pins (stored in the dog's NVS). Short dog_pins_packet_t, same 'W','D' magic.
//   PINS_GET  watch -> dog   "which pins do you use?"
//   PINS_SET  watch -> dog   "use and save these pins"
//   PINS      dog -> watch   pins the dog uses now + result; seq is copied from the request
#define DOG_PKT_PINS_GET        4
#define DOG_PKT_PINS_SET        5
#define DOG_PKT_PINS            6
enum {
    DOG_PINS_CURRENT = 0,   // answer to PINS_GET
    DOG_PINS_SAVED,
    DOG_PINS_BAD_GPIO,      // flash / PSRAM / USB / boot / mic pin, or no such GPIO
    DOG_PINS_SAME,          // TRIG and ECHO on one pin
    DOG_PINS_USED_SERVO,
    DOG_PINS_USED_AUDIO,
    DOG_PINS_NVS_FAIL,
};
typedef struct __attribute__((packed)) {
    uint8_t magic[2];   // 'W','D'
    uint8_t type;       // DOG_PKT_PINS*
    uint8_t seq;
    uint8_t trig;
    uint8_t echo;
    uint8_t result;     // PINS: DOG_PINS_*
} dog_pins_packet_t;

// Obstacle sensor sounds and threshold. The dog runs its own safety routine, so it has to know what the watch shows.
//   SENSOR_SET  watch -> dog   "use and save these"
//   SENSOR_ACK  dog -> watch   the same packet back (same seq) once stored
#define DOG_PKT_SENSOR_SET      7
#define DOG_PKT_SENSOR_ACK      8
typedef struct __attribute__((packed)) {
    uint8_t magic[2];   // 'W','D'
    uint8_t type;       // DOG_PKT_SENSOR_*
    uint8_t seq;
    uint8_t trip_aud;   // 0 test tone, 1 bark, 2 mute
    uint8_t clear_aud;
    uint8_t thresh;     // cm
} dog_sensor_packet_t;

typedef struct {
    uint8_t mac[6];
    dog_packet_t pkt;
} rx_item_t;

static QueueHandle_t s_q = NULL;
static volatile bool s_running = false;

bool dog_espnow_is_running(void) { return s_running; }

// ---- radio helpers -------------------------------------------------------------------------------------------
// Runs in the Wi-Fi task: copy and return, everything else happens in dog_task().
static void on_recv(const esp_now_recv_info_t *info, const uint8_t *data, int len) {
    if (!info || !info->src_addr || !data || !s_q) return;
    if (len < 3 || data[0] != 'W' || data[1] != 'D') return;
    bool normal = len == (int)sizeof(dog_packet_t) && (data[2] == DOG_PKT_DISCOVER || data[2] == DOG_PKT_CTRL);
    bool pins = len == (int)sizeof(dog_pins_packet_t) && (data[2] == DOG_PKT_PINS_GET || data[2] == DOG_PKT_PINS_SET);
    bool sens = len == (int)sizeof(dog_sensor_packet_t) && data[2] == DOG_PKT_SENSOR_SET;
    if (!normal && !pins && !sens) return;
    rx_item_t it = {};
    memcpy(it.mac, info->src_addr, 6);
    memcpy(&it.pkt, data, len);                 // a pins packet only fills the first bytes
    xQueueSend(s_q, &it, 0);
}

// The peer has to use the Wi-Fi interface that is up: the STA interface in AP+STA mode, the AP interface when the dog
// runs as a pure SoftAP (no saved router). Re-added when the mode changed since the last time.
static bool ensure_peer(const uint8_t *mac) {
    wifi_mode_t mode = WIFI_MODE_NULL;
    esp_wifi_get_mode(&mode);
    wifi_interface_t ifx = (mode == WIFI_MODE_AP) ? WIFI_IF_AP : WIFI_IF_STA;

    if (esp_now_is_peer_exist(mac)) {
        esp_now_peer_info_t cur;
        if (esp_now_get_peer(mac, &cur) == ESP_OK && cur.ifidx == ifx) return true;
        esp_now_del_peer(mac);
    }
    esp_now_peer_info_t pi = {};
    memcpy(pi.peer_addr, mac, 6);
    pi.channel = 0;                 // 0 = whatever channel the radio is on now
    pi.ifidx = ifx;
    pi.encrypt = false;
    esp_err_t e = esp_now_add_peer(&pi);
    if (e != ESP_OK && e != ESP_ERR_ESPNOW_EXIST) {
        ESP_LOGW(TAG, "esp_now_add_peer: %s", esp_err_to_name(e));
        return false;
    }
    return true;
}

static void send_status(const uint8_t *mac, uint8_t seq) {
    if (!ensure_peer(mac)) return;
    dog_packet_t p = {};
    p.magic[0] = 'W'; p.magic[1] = 'D';
    p.type = DOG_PKT_STATUS;
    p.seq = seq;
    uint8_t pri = 0; wifi_second_chan_t sec;
    if (esp_wifi_get_channel(&pri, &sec) == ESP_OK) p.chan = pri;
    float d = sensor_get_distance();
    p.dist = (d < 0.f || d > 254.f) ? 255 : (uint8_t)d;
    int v = audio_get_volume();
    p.vol = (uint8_t)(v < 0 ? 0 : (v > 100 ? 100 : v));
    p.flags = (sensor_is_safety_locked() ? DOG_FLAG_SAFETY_LOCK : 0) | (sensor_is_enabled() ? DOG_FLAG_SENSOR_ARMED : 0);
    esp_err_t e = esp_now_send(mac, (const uint8_t *)&p, sizeof(p));
    if (e != ESP_OK) {
        ESP_LOGW(TAG, "status send: %s", esp_err_to_name(e));
        esp_now_del_peer(mac);      // re-created (with the right interface) on the next try
    }
}

// ---- sensor pins ---------------------------------------------------------------------------------------------
// ESP32-S3 N8R8. Keep in sync with SENSOR_GPIOS[] in the watch (app_dog_ui.c).
static bool pin_usable(int p) {
    return (p >= 1 && p <= 18) || p == 21 || (p >= 38 && p <= 40) || p == 43 || p == 44 || p == 47 || p == 48;
}

static uint8_t check_pins(int trig, int echo) {
    if (!pin_usable(trig) || !pin_usable(echo)) return DOG_PINS_BAD_GPIO;
    if (trig == echo) return DOG_PINS_SAME;
    int s[4] = {0};
    servo_get_pins(&s[0], &s[1], &s[2], &s[3]);
    for (int i = 0; i < 4; i++) if (trig == s[i] || echo == s[i]) return DOG_PINS_USED_SERVO;
    int a[3] = {0};
    audio_get_pins(&a[0], &a[1], &a[2]);
    for (int i = 0; i < 3; i++) if (trig == a[i] || echo == a[i]) return DOG_PINS_USED_AUDIO;
    return DOG_PINS_SAVED;                      // passed
}

static void handle_pins(const uint8_t *mac, const dog_pins_packet_t &req) {
    uint8_t result = DOG_PINS_CURRENT;
    if (req.type == DOG_PKT_PINS_SET) {
        result = check_pins(req.trig, req.echo);
        if (result == DOG_PINS_SAVED && !sensor_set_pins(req.trig, req.echo)) result = DOG_PINS_NVS_FAIL;
        ESP_LOGI(TAG, "sensor pins request: trig=%u echo=%u -> result %u",
                 (unsigned)req.trig, (unsigned)req.echo, (unsigned)result);
    }
    if (!ensure_peer(mac)) return;
    int trig = 0, echo = 0;
    sensor_get_pins(&trig, &echo);
    dog_pins_packet_t p = {};
    p.magic[0] = 'W'; p.magic[1] = 'D';
    p.type = DOG_PKT_PINS;
    p.seq = req.seq;
    p.trig = (uint8_t)trig;
    p.echo = (uint8_t)echo;
    p.result = result;
    esp_err_t e = esp_now_send(mac, (const uint8_t *)&p, sizeof(p));
    if (e != ESP_OK) ESP_LOGW(TAG, "pins reply: %s", esp_err_to_name(e));
}

// ---- sensor sounds / threshold from the watch ------------------------------------------------------------------
static void handle_sensor_set(const uint8_t *mac, dog_sensor_packet_t req) {
    static const char *SOUND[3] = { "test_beep", "dog_bark", "none" };
    if (req.trip_aud > 2 || req.clear_aud > 2 || req.thresh < 5 || req.thresh > 100) return;
    if (strcmp(sensor_get_tripped_audio(), SOUND[req.trip_aud]) != 0 ||
        strcmp(sensor_get_cleared_audio(), SOUND[req.clear_aud]) != 0) {
        sensor_set_audio_actions(SOUND[req.trip_aud], SOUND[req.clear_aud]);      // saved in NVS
    }
    if (sensor_get_threshold() != req.thresh) sensor_set_threshold(req.thresh);   // saved in NVS
    ESP_LOGI(TAG, "sensor settings from the watch: trip=%s clear=%s thresh=%u cm",
             SOUND[req.trip_aud], SOUND[req.clear_aud], (unsigned)req.thresh);
    if (!ensure_peer(mac)) return;
    req.type = DOG_PKT_SENSOR_ACK;
    esp_now_send(mac, (const uint8_t *)&req, sizeof(req));
}

// ---- gestures ------------------------------------------------------------------------------------------------
static void run_gesture(uint8_t g) {
    switch (g) {
        case DOG_G_STAND:          servo_set_action("stand"); break;
        case DOG_G_SIT:            servo_set_action("sit"); break;
        case DOG_G_RELAX:          servo_set_action_bypass("stop"); break;   // also works while the obstacle lock is on
        case DOG_G_CRAWL:          servo_set_action("crawl"); break;
        case DOG_G_LEAP:           servo_set_action("leap_forward"); break;
        case DOG_G_STEP_FWD:       servo_set_action("step_forward"); break;
        case DOG_G_STEP_BACK:      servo_set_action("step_backward"); break;
        case DOG_G_WAVE_L:         servo_set_action("left_wave"); break;
        case DOG_G_WAVE_R:         servo_set_action("right_wave"); break;
        case DOG_G_WAVE_BL:        servo_set_action("back_left_wave"); break;
        case DOG_G_WAVE_BR:        servo_set_action("back_right_wave"); break;
        case DOG_G_STRETCH_DOWN:   servo_set_action("stretch_down"); break;
        case DOG_G_STRETCH_BACK:   servo_set_action("stretch_back"); break;
        case DOG_G_BARK:           audio_play("dog_bark"); break;
        case DOG_G_BEEP:           audio_play_test_beep(); break;
        case DOG_G_VOL_DOWN: {
            int v = audio_get_volume() - DOG_VOL_STEP;
            audio_set_volume(v < 0 ? 0 : v);
            break;
        }
        case DOG_G_VOL_UP: {
            int v = audio_get_volume() + DOG_VOL_STEP;
            audio_set_volume(v > 100 ? 100 : v);
            break;
        }
        case DOG_G_SENSOR_TOGGLE:  sensor_set_enabled(!sensor_is_enabled()); break;
        default: return;
    }
    ESP_LOGI(TAG, "gesture %d", (int)g);
}

static int clamp100(int v) { return v > 100 ? 100 : (v < -100 ? -100 : v); }

// ---- control task --------------------------------------------------------------------------------------------
static void dog_task(void *arg) {
    (void)arg;
    rx_item_t it;
    uint8_t seq = 0;
    uint8_t ctrl_mac[6] = {0};
    bool have_ctrl = false, driving = false, gseq_valid = false;
    uint8_t last_gseq = 0;
    int64_t last_ctrl_us = 0, last_status_us = 0;

    while (true) {
        bool got = (xQueueReceive(s_q, &it, pdMS_TO_TICKS(40)) == pdTRUE);
        int64_t now = esp_timer_get_time();

        if (got && it.pkt.type == DOG_PKT_DISCOVER) {
            ESP_LOGI(TAG, "DISCOVER from %02x:%02x:%02x:%02x:%02x:%02x", it.mac[0], it.mac[1], it.mac[2], it.mac[3], it.mac[4], it.mac[5]);
            send_status(it.mac, seq++);
        } else if (got && (it.pkt.type == DOG_PKT_PINS_GET || it.pkt.type == DOG_PKT_PINS_SET)) {
            dog_pins_packet_t req;
            memcpy(&req, &it.pkt, sizeof(req));
            handle_pins(it.mac, req);
        } else if (got && it.pkt.type == DOG_PKT_SENSOR_SET) {
            dog_sensor_packet_t req;
            memcpy(&req, &it.pkt, sizeof(req));
            handle_sensor_set(it.mac, req);
        } else if (got && it.pkt.type == DOG_PKT_CTRL) {
            bool new_link = !have_ctrl || memcmp(ctrl_mac, it.mac, 6) != 0 || (now - last_ctrl_us) > 1000000;
            if (new_link) {
                memcpy(ctrl_mac, it.mac, 6);
                have_ctrl = true;
                gseq_valid = false;         // adopt the watch's gesture counter without running a stale gesture
                ESP_LOGI(TAG, "controller linked: %02x:%02x:%02x:%02x:%02x:%02x", it.mac[0], it.mac[1], it.mac[2], it.mac[3], it.mac[4], it.mac[5]);
                send_status(ctrl_mac, seq++);
                last_status_us = now;
            }
            last_ctrl_us = now;
            const dog_packet_t &p = it.pkt;

            bool ran_gesture = false;
            if (!gseq_valid) {
                last_gseq = p.gseq;
                gseq_valid = true;
            } else if (p.gseq != last_gseq) {
                last_gseq = p.gseq;
                if (p.gesture != DOG_G_NONE) {
                    run_gesture(p.gesture);
                    ran_gesture = true;
                    driving = false;
                }
            }

            if (!ran_gesture) {
                int thr = clamp100(p.throttle);
                int st = clamp100(p.steer);
                if (DOG_TURN_INVERT) st = -st;
                int l = clamp100(thr + st);                  // arcade mixing, same as the car receiver
                int r = clamp100(thr - st);
                if (abs(l) >= DOG_DEAD_PCT || abs(r) >= DOG_DEAD_PCT) {
                    servo_drive(l, r);
                    driving = true;
                } else if (driving) {
                    servo_drive(0, 0);                       // released: stand
                    driving = false;
                }
            }
        }

        // heartbeat so the watch knows the link is alive
        if (have_ctrl && (now - last_ctrl_us) < (int64_t)DOG_LINK_IDLE_MS * 1000 &&
            (now - last_status_us) >= (int64_t)DOG_STATUS_EVERY_MS * 1000) {
            send_status(ctrl_mac, seq++);
            last_status_us = now;
        }

        // failsafe: the remote went silent while the dog was walking
        if (driving && (now - last_ctrl_us) > (int64_t)DOG_CTRL_TIMEOUT_MS * 1000) {
            ESP_LOGW(TAG, "no control packets for %d ms: stopping", DOG_CTRL_TIMEOUT_MS);
            servo_drive(0, 0);
            driving = false;
        }
    }
}

void dog_espnow_init(void) {
    if (s_running) return;
    s_q = xQueueCreate(8, sizeof(rx_item_t));
    if (!s_q) { ESP_LOGE(TAG, "no memory for the receive queue"); return; }

    esp_err_t e = esp_now_init();
    if (e != ESP_OK) {
        ESP_LOGE(TAG, "esp_now_init: %s", esp_err_to_name(e));
        return;
    }
    esp_now_register_recv_cb(on_recv);
    xTaskCreate(dog_task, "dog_espnow", 4096, NULL, 4, NULL);
    s_running = true;

    uint8_t sta[6] = {0}, ap[6] = {0};
    esp_wifi_get_mac(WIFI_IF_STA, sta);
    esp_wifi_get_mac(WIFI_IF_AP, ap);
    ESP_LOGI(TAG, "ESP-NOW dog control ready. MAC (STA) %02x:%02x:%02x:%02x:%02x:%02x, (AP) %02x:%02x:%02x:%02x:%02x:%02x",
             sta[0], sta[1], sta[2], sta[3], sta[4], sta[5], ap[0], ap[1], ap[2], ap[3], ap[4], ap[5]);
}

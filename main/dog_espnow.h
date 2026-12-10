// main\dog_espnow.h
//
// Direct ESP-NOW control of the robot dog from the smartwatch "Dog" app (ROBOT profile only).
// No router, no pairing: the watch broadcasts DISCOVER while it hops through the Wi-Fi channels, the dog answers
// with a STATUS packet (which carries the channel it is on), then the watch sends CTRL packets 20 times a second.
#pragma once
#include <stdbool.h>

#ifdef __cplusplus
extern "C" {
#endif

void dog_espnow_init(void);         // starts ESP-NOW + the control task (call after wifi_manager_init())
bool dog_espnow_is_running(void);

#ifdef __cplusplus
}
#endif

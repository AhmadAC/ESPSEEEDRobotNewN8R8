#pragma once
#include <stdint.h>
#include <stdbool.h>
#include <stddef.h>

void servo_controller_init(void);
void servo_set_target(const char *id, int angle);
void servo_set_target_silent(const char *id, int angle);
void servo_apply_targets(void);
void servo_set_action(const char *action_name);
void servo_set_action_bypass(const char *action_name);
// Smartwatch Dog app: continuous walking / turning, see servo_animation_drive().
// left_pct / right_pct -100..100. Both (near) zero ends the walk with a stand pose.
void servo_drive(int left_pct, int right_pct);
void servo_get_angles(int *ll, int *hr, int *hl, int *lr);
void servo_get_offsets(int *ll, int *hr, int *hl, int *lr);

void servo_set_pins(int ll, int hr, int hl, int lr);
void servo_get_pins(int *ll, int *hr, int *hl, int *lr);

void servo_set_leg_names(const char *hl, const char *hr, const char *ll, const char *lr);
void servo_get_leg_names(char *hl, char *hr, char *ll, char *lr, size_t max_len);

char* servo_get_calibrations_json(void);
char* servo_get_calibrations_cpp(void);
void  servo_set_calibration(const char *target, int ll, int hr, int hl, int lr, bool save_to_nvs);
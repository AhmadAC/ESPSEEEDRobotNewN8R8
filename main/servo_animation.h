#pragma once
#include <stdint.h>
#include <stdbool.h>

void servo_animation_init(void);
void servo_animation_start(int anim_id);
void servo_animation_stop(void);
int  servo_animation_get_active(void);
void servo_animation_apply_staggered(void);

// Drive gait for the smartwatch Dog app (anim 15): a diagonal trot where the left-side and right-side
// legs get their own signed amplitude. left_pct / right_pct are -100..100 (+ = forward):
//   both +  -> walk forward        both -  -> walk backward
//   L - R + -> pivot left          L + R - -> pivot right      different magnitudes -> an arc
// Call it again with new values to steer while walking; it does not restart the gait.
void servo_animation_drive(int left_pct, int right_pct);
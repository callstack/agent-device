// Checks the timing rules of Contact.h. A failed check aborts with its line.
#include "Contact.h"

#include <assert.h>

int main(void) {
  // The app's own speed sets the limit, but a slow app cannot raise it past the cap.
  assert(contactPromptLimit(0.1) == kPromptFloorMs);
  assert(contactPromptLimit(7) == 21);
  assert(contactPromptLimit(40) == 24);

  size_t segment = 1;
  const ContactPoint path[] = {{0, 100, 0}, {0, 100, 50}, {0, 0, 150}};
  assert(contactPointAt(path, 3, &segment, 25).y == 100);
  assert(contactPointAt(path, 3, &segment, 100).y == 50);
  assert(contactPointAt(path, 3, &segment, 900).y == 0);

  assert(segment == 3);
  const ContactPoint turn[] = {{0, 0, 0}, {20, 0, 20}, {20, 0, 20}, {20, 40, 60}, {80, 40, 120}};
  segment = 1;
  assert(contactPointAt(turn, 5, &segment, 20).x == 20 && segment == 3);
  assert(contactPointAt(turn, 5, &segment, 30).y == 10);
  assert(contactPointAt(turn, 5, &segment, 90).x == 50);
  assert(contactPointAt(turn, 5, &segment, 120).x == 80);

  // The whole path stays between its ends, also when it is shorter than the usual primer and creep.
  for (int distance = 1; distance <= 600; distance += 7) {
    assert(contactTravel(distance, 250, 0) >= 0);
    assert(fabs(contactTravel(distance, 250, 250) - contactCreep(distance, 0)) < 1e-9);
    for (int ms = 0; ms < 2000; ms += 8) assert(contactCreep(distance, ms) >= 0 && contactCreep(distance, ms) <= distance + 1e-9);
  }

  // Two prompt answers, a display frame apart and after the quiet time, permit the lift.
  SettleGate gate = settleGate(20, 1000);
  settleAnswer(&gate, 1010, 1011);
  settleAnswer(&gate, 1063, 1064);
  assert(gate.firstPromptAt < 0);
  settleAnswer(&gate, 1065, 1066);
  settleAnswer(&gate, 1070, 1071);
  assert(!settleMayLift(&gate, -1, 1071));
  settleAnswer(&gate, 1084, 1085);
  assert(settleMayLift(&gate, -1, 1085));

  // An open question that is late keeps the finger down.
  assert(settleMayLift(&gate, 1090, 1100));
  assert(!settleMayLift(&gate, 1090, 1111));

  // A late answer starts the proof anew.
  settleAnswer(&gate, 1090, 1120);
  assert(!settleMayLift(&gate, -1, 1120));
  settleAnswer(&gate, 1121, 1122);
  assert(!settleMayLift(&gate, -1, 1122));
  settleAnswer(&gate, 1140, 1141);
  assert(settleMayLift(&gate, -1, 1141));
  return 0;
}

// Checks the timing rules of Contact.h. A failed check aborts with its line.
#include "Contact.h"

#include <assert.h>

int main(void) {
  // The app's own speed sets the limit, but a slow app cannot raise it past the cap.
  assert(contactPromptLimit(0.1) == kPromptFloorMs);
  assert(contactPromptLimit(7) == 21);
  assert(contactPromptLimit(40) == 24);

  size_t segment = 1;
  const ContactFrame path[] = {{0, 1, {{0, 100}}}, {50, 1, {{0, 100}}}, {150, 1, {{0, 0}}}};
  assert(frameAt(path, 3, &segment, 25).positions[0].y == 100);
  assert(frameAt(path, 3, &segment, 100).positions[0].y == 50);
  assert(frameAt(path, 3, &segment, 900).positions[0].y == 0);
  assert(segment == 3);
  const ContactFrame turn[] = {
    {0, 2, {{0, 0}, {100, 0}}}, {20, 2, {{20, 0}, {80, 0}}}, {20, 2, {{20, 0}, {80, 0}}},
    {60, 2, {{20, 40}, {80, 20}}}, {120, 2, {{80, 40}, {80, 60}}}
  };
  segment = 1;
  assert(frameAt(turn, 5, &segment, 20).positions[0].x == 20 && segment == 3);
  ContactFrame pair = frameAt(turn, 5, &segment, 30);
  assert(pair.positions[0].y == 10 && pair.positions[1].y == 5);
  assert(frameAt(turn, 5, &segment, 90).positions[0].x == 50);
  assert(frameAt(turn, 5, &segment, 120).positions[1].y == 60);
  ContactFrame changed = pair;
  assert(!moved(&pair, &changed));
  changed.positions[1].x++;
  assert(moved(&pair, &changed));

  ContactReceipts hand = {0};
  assert(!recordReceipt(&hand, 2, 9, false, false));
  assert(!recordReceipt(&hand, 2, 9, false, false));
  assert(recordReceipt(&hand, 2, 7, false, false));
  assert(!recordReceipt(&hand, 2, 7, true, false));
  assert(!recordReceipt(&hand, 2, 7, true, false));
  assert(!recordReceipt(&hand, 2, 8, true, false));
  assert(recordReceipt(&hand, 2, 9, true, false));
  hand = (ContactReceipts){0};
  assert(!recordReceipt(&hand, 2, 0, true, true));
  assert(recordReceipt(&hand, 2, 0, true, true));
  assert(!recordReceipt(&hand, 2, 0, true, true));
  hand = (ContactReceipts){0};
  assert(!recordReceipt(&hand, 2, 1, true, true));
  assert(!recordReceipt(&hand, 2, 0, true, true));
  assert(!recordReceipt(&hand, 2, 2, true, true));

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

  // A failed question leaves none open, and still does not permit the lift.
  settleRestart(&gate);
  assert(!settleMayLift(&gate, -1, 1150));
  settleAnswer(&gate, 1151, 1152);
  assert(!settleMayLift(&gate, -1, 1152));
  settleAnswer(&gate, 1170, 1171);
  assert(settleMayLift(&gate, -1, 1171));
  return 0;
}

// Checks the timing rules of Contact.h. A failed check aborts with its line.
#include "Contact.h"

#include <assert.h>

int main(void) {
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
  return 0;
}

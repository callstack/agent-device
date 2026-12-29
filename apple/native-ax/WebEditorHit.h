#import <Foundation/Foundation.h>

@protocol WebEditorElement <NSObject>
- (pid_t)pid;
- (uint64_t)traits;
- (id)parent;
@end

// WebKit hits the glyphs inside a populated editor. Accept only static text
// directly under the editor or under one plain group in the same process.
static id webEditorHit(id<WebEditorElement> hit, pid_t pid) {
  const uint64_t webGroup = 0x2200020000ULL, staticText = 1ULL << 6;
  if (![hit respondsToSelector:@selector(traits)] || ![hit respondsToSelector:@selector(pid)] ||
      hit.pid != pid || hit.traits != (webGroup | staticText)) return hit;
  id<WebEditorElement> current = hit;
  for (int i = 0; i < 2; ++i) {
    if (![current respondsToSelector:@selector(parent)]) break;
    current = current.parent;
    if (![current respondsToSelector:@selector(pid)] || current.pid != pid ||
        ![current respondsToSelector:@selector(traits)]) break;
    const uint64_t word = current.traits;
    if ((word & (1ULL << 47)) && (word & (1ULL << 18))) return current;
    if (word != webGroup) break;
  }
  return hit;
}

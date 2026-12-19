import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

/**
 * Cover lab: the #5533 descendant repro. The `terms` checkbox carries an 18x18 frame, and its
 * decorative glyph is 23.6x23.6 centered inside it, so the glyph overflows the checkbox by 2.8 pt
 * on each side. The glyph's box is hidden from accessibility, so a snapshot lists the checkbox and
 * no child, while the live hit test at the checkbox's centre answers the overflowing glyph.
 *
 * `cover-toggle` shows `cover-overlay`, an independent control above the same point: with the
 * cover shown, a tap at the checkbox's centre reaches the overlay (`overlay-taps` counts it) and
 * the checkbox does not change. `terms-status` is the checkbox's own callback witness.
 *
 * The reporter's minimal shape drew the glyph with `react-native-svg`; the fixture keeps the
 * accessibility-relevant shape (an oversized, accessibility-hidden, touch-passing child of the
 * Pressable) with plain views so the fixture stays JavaScript-only.
 */
export function CoverLabScreen() {
  const [checked, setChecked] = useState(false);
  const [coverShown, setCoverShown] = useState(false);
  const [plainCoverShown, setPlainCoverShown] = useState(false);
  const [overlayTaps, setOverlayTaps] = useState(0);

  return (
    <View style={styles.frame} testID="cover-lab-root">
      <Text style={styles.title}>Cover lab</Text>
      <Text style={styles.status} testID="terms-status">
        {checked ? 'checked' : 'unchecked'}
      </Text>
      <View style={styles.stage}>
        <Pressable
          accessibilityLabel="I accept the terms"
          accessibilityRole="checkbox"
          accessibilityState={{ checked }}
          onPress={() => setChecked((current) => !current)}
          style={styles.terms}
          testID="terms"
        >
          <View
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            style={styles.decoration}
          >
            <View style={styles.glyph} />
          </View>
        </Pressable>
        {coverShown ? (
          <Pressable
            accessibilityLabel="Terms cover"
            onPress={() => setOverlayTaps((count) => count + 1)}
            style={styles.overlay}
            testID="cover-overlay"
          />
        ) : null}
        {plainCoverShown ? <View style={styles.plainOverlay} /> : null}
      </View>
      <Text style={styles.status} testID="overlay-taps">
        {`overlay taps ${overlayTaps}`}
      </Text>
      <Pressable
        accessibilityLabel="Toggle cover"
        accessibilityRole="button"
        onPress={() => setCoverShown((shown) => !shown)}
        style={styles.toggle}
        testID="cover-toggle"
      >
        <Text style={styles.toggleLabel}>{coverShown ? 'Hide cover' : 'Show cover'}</Text>
      </Pressable>
      <Text style={styles.status} testID="cover-state">
        {coverShown ? 'shown' : 'hidden'}
      </Text>
      <Pressable
        accessibilityLabel="Toggle plain cover"
        accessibilityRole="button"
        onPress={() => setPlainCoverShown((shown) => !shown)}
        style={styles.toggle}
        testID="plain-cover-toggle"
      >
        <Text style={styles.toggleLabel}>
          {plainCoverShown ? 'Hide plain cover' : 'Show plain cover'}
        </Text>
      </Pressable>
      <Text style={styles.status} testID="plain-cover-state">
        {plainCoverShown ? 'shown' : 'hidden'}
      </Text>
    </View>
  );
}

const GLYPH_SIZE = 23.6;
const TERMS_SIZE = 18;

const styles = StyleSheet.create({
  frame: { flex: 1, gap: 16, padding: 24, paddingTop: 72, backgroundColor: '#fff' },
  title: { fontSize: 24, fontWeight: '700' },
  status: { fontSize: 16 },
  stage: { width: 160, height: 160, alignItems: 'center', justifyContent: 'center' },
  terms: {
    width: TERMS_SIZE,
    height: TERMS_SIZE,
    alignItems: 'center',
    justifyContent: 'center',
  },
  decoration: {
    width: TERMS_SIZE,
    height: TERMS_SIZE,
    alignItems: 'center',
    justifyContent: 'center',
  },
  glyph: {
    width: GLYPH_SIZE,
    height: GLYPH_SIZE,
    borderRadius: 3.4,
    borderWidth: 0.42,
    borderColor: '#888',
  },
  overlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: 'rgba(255, 190, 0, 0.35)',
  },
  // The unnamed independent cover: no identifier, no label, no role, so a snapshot never lists it
  // and the walk meets it as an unnamed cover above the target.
  plainOverlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: 'rgba(120, 160, 255, 0.35)',
  },
  toggle: {
    alignSelf: 'flex-start',
    borderRadius: 8,
    backgroundColor: '#eee',
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  toggleLabel: { fontSize: 16 },
});

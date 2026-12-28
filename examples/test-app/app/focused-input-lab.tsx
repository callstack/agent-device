import { type ComponentRef, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

/** A `Pressable` is one accessibility element, so iOS leaves the input inside it out of the tree. */
function WrappedInput({
  id,
  label,
  secure = false,
}: {
  id: string;
  label: string;
  secure?: boolean;
}) {
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  const [value, setValue] = useState('');
  return (
    <Pressable
      accessibilityLabel={label}
      onPress={() => input.current?.focus()}
      style={styles.row}
      testID={id}
    >
      <Text>{label}</Text>
      <View style={styles.slot}>
        <TextInput
          autoCapitalize="none"
          autoCorrect={false}
          onChangeText={setValue}
          secureTextEntry={secure}
          style={styles.input}
          testID={`${id}-input`}
          textContentType="none"
          value={value}
        />
      </View>
    </Pressable>
  );
}

export default function FocusedInputLabRoute() {
  const second = useRef<ComponentRef<typeof TextInput>>(null);
  return (
    <View style={styles.screen}>
      <WrappedInput id="password-field" label="Wrapped secure" secure />
      <WrappedInput id="plain-field" label="Wrapped plain" />
      <Pressable
        accessibilityLabel="Two inputs"
        onPress={() => second.current?.focus()}
        style={styles.row}
        testID="pair-field"
      >
        <TextInput style={styles.input} testID="pair-first-input" />
        <TextInput ref={second} style={styles.input} testID="pair-second-input" />
      </Pressable>
      <TextInput
        autoCapitalize="none"
        autoCorrect={false}
        style={styles.input}
        testID="standalone-field"
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, gap: 12, padding: 20, paddingTop: 110, backgroundColor: '#fff' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 8, borderWidth: 1 },
  slot: { flex: 1 },
  input: { minWidth: 90, height: 36, borderWidth: 1, borderColor: '#888', paddingHorizontal: 8 },
});

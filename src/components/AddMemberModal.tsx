import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import Animated, { FadeIn } from 'react-native-reanimated';

import { GroupServiceError, groupService, type GroupMemberProfile } from '@/services/GroupService';
import { theme } from '@/theme/theme';
import { isValidInviteEmail } from '@/utils/groupInvite';

type AddMemberModalProps = {
  visible: boolean;
  groupId: string;
  groupName: string;
  onMemberAdded: (member: GroupMemberProfile) => void;
  onClose: () => void;
};

export function AddMemberModal({ visible, groupId, groupName, onMemberAdded, onClose }: AddMemberModalProps) {
  const [email, setEmail] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [focused, setFocused] = useState(false);
  const submittingRef = useRef(false);
  const canSubmit = isValidInviteEmail(email) && !isSubmitting;
  const titleName = groupName.trim() || 'this group';

  useEffect(() => {
    if (!visible) return;
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
  }, [visible]);

  function reset() {
    setEmail('');
    setError(null);
    setFocused(false);
  }

  function dismiss() {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    reset();
    onClose();
  }

  function onChangeEmail(value: string) {
    if (error) setError(null);
    setEmail(value);
  }

  async function handleSubmit() {
    if (submittingRef.current || !isValidInviteEmail(email)) return;

    submittingRef.current = true;
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setIsSubmitting(true);
    setError(null);

    try {
      const member = await groupService.inviteMemberByEmail(groupId, email);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      onMemberAdded(member);
      reset();
      onClose();
    } catch (caught) {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
      if (caught instanceof GroupServiceError) {
        setError(caught.message);
        return;
      }
      setError('Could not add this member. Try again.');
    } finally {
      submittingRef.current = false;
      setIsSubmitting(false);
    }
  }

  return (
    <Modal visible={visible} animationType="fade" transparent statusBarTranslucent onRequestClose={dismiss}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : 'height'} style={styles.overlay}>
        <Pressable accessibilityRole="button" accessibilityLabel="Dismiss" style={StyleSheet.absoluteFill} onPress={dismiss} />

        <View style={styles.card}>
          <View style={styles.header}>
            <Text style={styles.title}>Add Member</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Close"
              hitSlop={10}
              onPress={dismiss}
              style={({ pressed }) => [styles.closeButton, pressed && styles.closePressed]}
            >
              <Ionicons name="close" size={15} color={theme.colors.textSecondary} />
            </Pressable>
          </View>
          <Text style={styles.subtitle}>{`Add someone to ${titleName} with the email on their Velor account.`}</Text>
          <Text style={styles.label}>Friend&apos;s email address</Text>

          <View style={[styles.field, focused && styles.fieldFocused]}>
            <TextInput
              value={email}
              onChangeText={onChangeEmail}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              placeholder="name@example.com"
              placeholderTextColor={theme.colors.textMuted}
              keyboardType="email-address"
              autoCapitalize="none"
              autoCorrect={false}
              textContentType="emailAddress"
              autoComplete="email"
              inputMode="email"
              selectionColor={theme.colors.accent}
              style={styles.input}
              accessibilityLabel="Friend's email address"
            />
          </View>

          {error ? (
            <Animated.View key={error} entering={FadeIn.duration(180)} style={styles.errorBanner}>
              <Text style={styles.errorText}>{error}</Text>
            </Animated.View>
          ) : null}

          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Add to Group"
            disabled={!canSubmit}
            onPress={() => {
              void handleSubmit();
            }}
            style={({ pressed }) => [
              styles.button,
              !canSubmit && styles.buttonDisabled,
              canSubmit && pressed && styles.buttonPressed,
            ]}
          >
            {isSubmitting ? (
              <ActivityIndicator color={theme.colors.accentText} />
            ) : (
              <Text style={[styles.buttonText, !canSubmit && styles.buttonTextDisabled]}>Add to Group</Text>
            )}
          </Pressable>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    justifyContent: 'center',
    paddingHorizontal: 20,
    backgroundColor: theme.colors.scrim,
  },
  card: {
    backgroundColor: theme.colors.surface,
    borderRadius: theme.radius.xl,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.borderStrong,
    padding: 20,
  },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 },
  title: { fontSize: 20, fontWeight: '700', letterSpacing: -0.4, color: theme.colors.textPrimary },
  closeButton: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: theme.colors.surfaceElevated,
  },
  closePressed: { backgroundColor: theme.colors.surfacePressed },
  subtitle: { fontSize: 14, lineHeight: 20, color: theme.colors.textSecondary, marginBottom: 16 },
  label: { fontSize: 13, fontWeight: '600', color: theme.colors.textSecondary, marginBottom: 8 },
  field: {
    height: 52,
    justifyContent: 'center',
    paddingHorizontal: 14,
    backgroundColor: theme.colors.canvas,
    borderRadius: theme.radius.md,
    borderWidth: 1,
    borderColor: theme.colors.border,
  },
  fieldFocused: { borderColor: theme.colors.accentBorder },
  input: {
    color: theme.colors.textPrimary,
    fontSize: 16,
    fontWeight: '500',
    paddingVertical: 0,
  },
  errorBanner: {
    marginTop: 12,
    backgroundColor: theme.colors.dangerBorder,
    borderRadius: theme.radius.full,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  errorText: { color: theme.colors.danger, fontSize: 14, fontWeight: '600' },
  button: {
    height: 52,
    borderRadius: theme.radius.md,
    marginTop: 18,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: theme.colors.accent,
  },
  buttonPressed: { backgroundColor: theme.colors.accentPressed },
  buttonDisabled: {
    backgroundColor: theme.colors.surfaceElevated,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.border,
  },
  buttonText: { color: theme.colors.accentText, fontSize: 16, fontWeight: '700' },
  buttonTextDisabled: { color: theme.colors.textMuted, fontWeight: '600' },
});

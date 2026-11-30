import { t } from '../../../i18n';
import { useLocale } from '../../../hooks/useLocale';
import { useRoom } from '../../../hooks/useRoom';
import { answerKeyboardGamepadPrompt } from '../../../core/stream/keyboard_gamepad_prompt';
import { updateKeyboardGamepadConfig } from '../../../core/ui/input_bindings';
import { KeyboardGamepadProfilePicker } from './KeyboardGamepadProfilePicker';
import { useKeyboardGamepadPrompt } from './useKeyboardGamepadPrompt';

/** Offers the keyboard-and-mouse virtual pad when a host allows only gamepad input. */
export function KeyboardGamepadPromptToast() {
  useLocale();
  const prompt = useKeyboardGamepadPrompt();
  const { peers } = useRoom();

  if (!prompt) return null;
  const hostName = peers.find((peer) => peer.id === prompt.slotPeerId)?.username || prompt.slotPeerId.slice(0, 6);

  const answer = (update?: Parameters<typeof updateKeyboardGamepadConfig>[0]) => {
    if (update) updateKeyboardGamepadConfig(update);
    answerKeyboardGamepadPrompt(prompt.slotPeerId);
  };

  return (
    <div className="chat-file-toast" role="dialog" aria-label={t('keyboardGamepad.promptTitle')}>
      <p className="chat-file-toast-title">
        <strong className="chat-file-toast-person">{t('keyboardGamepad.promptTitle')}</strong>
      </p>
      <span>{t('keyboardGamepad.promptBody', { name: hostName })}</span>
      <KeyboardGamepadProfilePicker
        label={t('keyboardGamepad.profileLabel')}
        className="keyboard-gamepad-prompt-profiles"
      />
      <div>
        <button type="button" onClick={() => answer((prev) => ({ ...prev, promptDisabled: true }))}>
          {t('keyboardGamepad.promptNever')}
        </button>
        <button type="button" onClick={() => answer()}>
          {t('keyboardGamepad.promptLater')}
        </button>
        <button type="button" className="btn-primary" onClick={() => answer((prev) => ({ ...prev, enabled: true }))}>
          {t('keyboardGamepad.promptAccept')}
        </button>
      </div>
    </div>
  );
}

/**
 * The offer to use the keyboard as a gamepad is raised by the watched stream card but shown
 * in the room's consent notification stack, so the two meet through this small store.
 */
export interface KeyboardGamepadPrompt {
  slotPeerId: string;
}

type Listener = () => void;

let currentPrompt: KeyboardGamepadPrompt | null = null;
const listeners = new Set<Listener>();
// Peers whose prompt was answered this session; it is not offered again for them.
const answeredPeers = new Set<string>();

function emit(): void {
  listeners.forEach((listener) => listener());
}

export function getKeyboardGamepadPrompt(): KeyboardGamepadPrompt | null {
  return currentPrompt;
}

export function subscribeKeyboardGamepadPrompt(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function wasKeyboardGamepadPromptAnswered(slotPeerId: string): boolean {
  return answeredPeers.has(slotPeerId);
}

export function showKeyboardGamepadPrompt(slotPeerId: string): void {
  if (answeredPeers.has(slotPeerId) || currentPrompt?.slotPeerId === slotPeerId) return;
  currentPrompt = { slotPeerId };
  emit();
}

/** Withdraws the prompt without recording an answer, e.g. when a physical pad shows up. */
export function hideKeyboardGamepadPrompt(slotPeerId: string): void {
  if (currentPrompt?.slotPeerId !== slotPeerId) return;
  currentPrompt = null;
  emit();
}

export function answerKeyboardGamepadPrompt(slotPeerId: string): void {
  answeredPeers.add(slotPeerId);
  hideKeyboardGamepadPrompt(slotPeerId);
}

import type { ChatMessage } from '../types.ts';

export function shouldPlayChatSound(appFocused: boolean, sidebarCollapsed: boolean, sidebarTab: string): boolean {
  return !appFocused || sidebarCollapsed || sidebarTab !== 'chat';
}

/** Live deliveries only; history synchronization never enters this policy. */
export function shouldNotifyChat(message: ChatMessage, known: ChatMessage[], localPeerId: string): boolean {
  return (
    !message.isSystem &&
    !message.deletedAt &&
    !message.editedAt &&
    !message.revision &&
    message.authorId !== localPeerId &&
    !known.some((item) => item.id === message.id)
  );
}

const PREVIEW_CHARACTERS = 180;

/** Plain one-line text of a message for notices, without the Markdown the chat renders. */
export function chatMessagePreview(message: Pick<ChatMessage, 'text' | 'file'>): string {
  if (message.file) return `📎 ${message.file.name}`;
  const text = message.text
    .slice(0, PREVIEW_CHARACTERS * 20)
    .replace(/```[^\n`]*\n?/g, ' ')
    .replace(/!?\[([^\]\n]+)\]\([^)\s]+\)/g, '$1')
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+)/gm, '')
    .replace(/(\*\*|__|~~)(?=\S)(.+?)(?<=\S)\1/g, '$2')
    .replace(/(^|[^\w*])[*_](?=\S)([^*_\n]+?)(?<=\S)[*_](?![\w*])/g, '$1$2')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  const characters = [...text];
  return characters.length > PREVIEW_CHARACTERS
    ? `${characters.slice(0, PREVIEW_CHARACTERS).join('').trimEnd()}…`
    : text;
}

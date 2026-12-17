import { t } from '../../../i18n';
import { Copy, Download, FolderInput, Hash, Pencil, Reply, Trash2 } from 'lucide-react';
import { type ContextMenuAction } from '../../common/overlays/ContextMenu';

export interface ChatMessageActionsProps {
  own: boolean;
  onReply: () => void;
  onCopy: () => void;
  onCopyImage?: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onSave?: () => void;
  onSaveAs?: () => void;
  onCopyHash?: () => void;
  isFile?: boolean;
}

/** Shared by the message's dots button and its right-click shortcut. */
export function getChatMessageActions({ own, onReply, onCopy, onCopyImage, onEdit, onDelete, onSave, onSaveAs, onCopyHash, isFile }: ChatMessageActionsProps): ContextMenuAction[] {
  const actions: ContextMenuAction[] = [{ id: 'reply', get label() { return t("message.8630a0dc25e2"); }, icon: <Reply size={15} />, onSelect: onReply }];
  if (onSave) actions.push({ id: 'download', get label() { return t("common.download"); }, icon: <Download size={15} />, onSelect: onSave });
  if (isFile && onSaveAs && (!own || onSave)) actions.push({ id: 'save', get label() { return t("message.38d8e7eee23d"); }, icon: <FolderInput size={15} />, onSelect: onSaveAs });
  if (onCopyImage) actions.push({ id: 'copy-image', get label() { return t("message.copyImage"); }, icon: <Copy size={15} />, onSelect: onCopyImage });
  if (onCopyHash) actions.push({ id: 'copy-hash', get label() { return t("message.255207d17041"); }, icon: <Hash size={15} />, onSelect: onCopyHash });
  if (!isFile) actions.push({ id: 'copy', get label() { return t("message.fd3fe5b385c4"); }, icon: <Copy size={15} />, onSelect: onCopy });
  if (own) {
    if (!isFile) actions.push({ id: 'edit', get label() { return t("message.2eba946b2e1e"); }, icon: <Pencil size={15} />, onSelect: onEdit });
    actions.push({ id: 'delete', get label() { return t("message.8b19518ff49b"); }, icon: <Trash2 size={15} />, danger: true, onSelect: onDelete });
  }
  return actions;
}

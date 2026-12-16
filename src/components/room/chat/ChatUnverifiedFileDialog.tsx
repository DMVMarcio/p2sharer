import { useRef } from 'react';
import { ShieldAlert } from 'lucide-react';
import { ModalDialog } from '../../common/overlays/ModalDialog';
import { t } from '../../../i18n';
import { useLocale } from '../../../hooks/useLocale';

interface Props {
  sender: string;
  fileName: string;
  onDecision: (download: boolean) => void;
}

/** Asks before downloading a large file whose author skipped the SHA-256 check. */
export function ChatUnverifiedFileDialog({ sender, fileName, onDecision }: Props) {
  useLocale();
  const accepted = useRef(false);
  return (
    <ModalDialog
      title={t('chat.fileUnverifiedTitle')}
      icon={<ShieldAlert size={19} />}
      className="chat-file-dialog"
      onClose={() => onDecision(accepted.current)}
      footer={(close) => (
        <>
          <button className="btn btn-secondary" onClick={close}>
            {t('message.bb9dbb406dcb')}
          </button>
          <button
            className="btn btn-primary"
            onClick={() => {
              accepted.current = true;
              close();
            }}
          >
            {t('chat.fileUnverifiedConfirm')}
          </button>
        </>
      )}
    >
      <p>{t('chat.fileUnverifiedWarning', { v0: sender, v1: fileName })}</p>
    </ModalDialog>
  );
}

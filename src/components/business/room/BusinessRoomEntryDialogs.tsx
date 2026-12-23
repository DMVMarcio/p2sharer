import { t } from '../../../i18n';
import { useLocale } from '../../../hooks/useLocale';
import { Captions, Clock, LockKeyhole } from 'lucide-react';
import React, { useState, type FormEvent } from 'react';
import { ModalDialog } from '../../common/overlays/ModalDialog';
import type { RoomEntryStep } from './useBusinessRoomEntry';

interface BusinessRoomEntryDialogsProps {
  step: RoomEntryStep;
  onConfirm: (password?: string) => void;
  onCancel: () => void;
}

function noticeKey(recorded: boolean, transcribed: boolean): string {
  if (recorded && transcribed) return 'business.room.noticeBoth';
  return recorded ? 'business.room.noticeRecord' : 'business.room.noticeTranscribe';
}

/** Steps between choosing a room and being inside it. */
export const BusinessRoomEntryDialogs: React.FC<BusinessRoomEntryDialogsProps> = ({ step, onConfirm, onCancel }) => {
  useLocale();
  const [password, setPassword] = useState('');

  if (step.kind === 'notice')
    return (
      <ModalDialog
        title={step.request.title}
        icon={<Captions size={18} />}
        onClose={onCancel}
        footer={(close) => (
          <>
            <button type="button" className="btn btn-secondary" onClick={close}>
              {t('business.room.cancel')}
            </button>
            <button type="button" className="btn btn-primary" onClick={() => onConfirm()}>
              {t('business.room.join')}
            </button>
          </>
        )}
      >
        <p>{t(noticeKey(step.recorded, step.transcribed))}</p>
      </ModalDialog>
    );

  if (step.kind === 'waiting')
    return (
      <ModalDialog
        title={t('business.room.waitingTitle')}
        icon={<Clock size={18} />}
        onClose={onCancel}
        footer={(close) => (
          <button type="button" className="btn btn-secondary" onClick={close}>
            {t('business.room.cancel')}
          </button>
        )}
      >
        <div className="business-room-waiting" role="status">
          <span className="loading-spinner" aria-hidden="true" />
          <p>{t('business.room.waitingBody')}</p>
        </div>
      </ModalDialog>
    );

  if (step.kind !== 'password') return null;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onConfirm(password);
    setPassword('');
  };
  return (
    <ModalDialog
      title={step.request.title}
      icon={<LockKeyhole size={18} />}
      onClose={() => {
        setPassword('');
        onCancel();
      }}
      footer={(close) => (
        <>
          <button type="button" className="btn btn-secondary" onClick={close}>
            {t('business.room.cancel')}
          </button>
          <button type="submit" form="biz-room-pass-form" className="btn btn-primary" disabled={!password || step.busy}>
            {t(step.busy ? 'business.room.joining' : 'business.room.join')}
          </button>
        </>
      )}
    >
      <form id="biz-room-pass-form" autoComplete="off" className="business-form-stack" onSubmit={submit}>
        <div className="form-group">
          <label htmlFor="biz-room-pass-input">{t('business.room.password')}</label>
          <input
            id="biz-room-pass-input"
            type="password"
            required
            autoFocus
            autoComplete="off"
            className="text-input"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
        </div>
      </form>
    </ModalDialog>
  );
};

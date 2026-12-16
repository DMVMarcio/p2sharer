import { useRef, useState } from 'react';
import { X } from 'lucide-react';
import { t } from '../../i18n';
import { AppIcon } from '../common/AppIcon';
import { TooltipButton } from '../common/overlays/TooltipButton';

interface SavedRoomsSearchProps {
  query: string;
  onQueryChange: (query: string) => void;
}

/** A magnifier that grows into the search field, and shrinks back once left empty. */
export function SavedRoomsSearch({ query, onQueryChange }: SavedRoomsSearchProps) {
  const [open, setOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  return (
    <div
      className={`saved-rooms-search ${open ? 'is-open' : ''}`}
      role="search"
      onBlur={(event) => {
        if (!query.trim() && !event.currentTarget.contains(event.relatedTarget)) {
          onQueryChange('');
          setOpen(false);
        }
      }}
    >
      <TooltipButton
        tooltip={t('home.searchRooms')}
        aria-label={t('home.searchRooms')}
        aria-expanded={open}
        className="saved-rooms-search-toggle"
        // Keep the field focused, so pressing the icon does not close and reopen it.
        onMouseDown={(event) => open && event.preventDefault()}
        onClick={() => {
          if (open && !query) {
            inputRef.current?.blur();
            setOpen(false);
            return;
          }
          setOpen(true);
          inputRef.current?.focus();
        }}
      >
        <AppIcon name="search" size={14} />
      </TooltipButton>
      <input
        ref={inputRef}
        type="text"
        autoComplete="off"
        className="saved-rooms-search-input"
        placeholder={t('home.searchRooms')}
        aria-label={t('home.searchRooms')}
        aria-hidden={!open}
        tabIndex={open ? 0 : -1}
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return;
          onQueryChange('');
          setOpen(false);
          inputRef.current?.blur();
        }}
      />
      {query && (
        <button
          type="button"
          className="saved-rooms-search-clear"
          aria-label={t('message.0f2bd88ef0ac')}
          onClick={() => {
            onQueryChange('');
            inputRef.current?.focus();
          }}
        >
          <X size={13} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

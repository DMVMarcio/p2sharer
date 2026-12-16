import React from 'react';
import {
  BookmarkPlus,
  Check,
  ChevronDown,
  Download,
  Funnel,
  Link,
  Minimize2,
  PanelRightDashed,
  PanelRight,
  Paperclip,
  SendHorizontal,
  SlidersHorizontal,
  Smile,
  Upload,
  type LucideIcon,
} from 'lucide-react';
import { CUSTOM_ICONS, type CustomIconName } from './custom_icons';

/** Glyphs the bundled set does not cover; they come from the icon library used elsewhere. */
const LIBRARY_ICONS = {
  'bookmark-plus': BookmarkPlus,
  check: Check,
  'chevron-down': ChevronDown,
  collapse: Minimize2,
  download: Download,
  'face-smile': Smile,
  filter: Funnel,
  link: Link,
  'panel-docked': PanelRight,
  'panel-floating': PanelRightDashed,
  'paper-clip': Paperclip,
  send: SendHorizontal,
  sliders: SlidersHorizontal,
  upload: Upload,
} satisfies Record<string, LucideIcon>;

export type AppIconName = CustomIconName | keyof typeof LIBRARY_ICONS;

interface AppIconProps {
  name: AppIconName;
  size?: number;
  className?: string;
}

/** Decorative interface icon. Controls that show only an icon provide their own accessible name. */
export const AppIcon: React.FC<AppIconProps> = ({ name, size = 16, className }) => {
  if (name in LIBRARY_ICONS) {
    const LibraryIcon = LIBRARY_ICONS[name as keyof typeof LIBRARY_ICONS];
    return <LibraryIcon size={size} className={className} aria-hidden="true" />;
  }
  const icon = CUSTOM_ICONS[name as CustomIconName];
  return (
    <svg
      width={size}
      height={size}
      viewBox={icon.viewBox}
      fill="none"
      className={className}
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: icon.body }}
    />
  );
};

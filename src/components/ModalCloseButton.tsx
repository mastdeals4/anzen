import { X } from 'lucide-react';

export interface ModalCloseButtonProps {
  onClick: () => void;
  label?: string;
  variant?: 'light' | 'dark';
  disabled?: boolean;
  className?: string;
}

/**
 * Shared accessible close button for modals, dialogs, and drawers.
 * Enforces a 36x36px (h-9 w-9) clickable target, 20px (w-5 h-5) crisp X icon,
 * high contrast on light or dark headers, and keyboard focus ring.
 */
export function ModalCloseButton({
  onClick,
  label = 'Close',
  variant = 'light',
  disabled = false,
  className = '',
}: ModalCloseButtonProps) {
  const toneClasses =
    variant === 'dark'
      ? 'text-white/90 bg-white/10 hover:bg-white/20 hover:text-white border border-white/20'
      : 'text-slate-700 bg-slate-100/90 hover:bg-slate-200 hover:text-slate-900 border border-slate-300/80';

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
      className={`no-compact inline-flex h-9 w-9 items-center justify-center rounded-lg shrink-0 transition cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-1 disabled:opacity-40 disabled:cursor-not-allowed ${toneClasses} ${className}`}
    >
      <X className="w-5 h-5 stroke-[2.25]" />
    </button>
  );
}

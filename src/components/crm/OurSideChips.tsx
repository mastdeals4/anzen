import { Paperclip } from 'lucide-react';
import {
  isPurchasePriceReceived,
  type PurchasePriceIndicatorOption,
} from '../../utils/purchasePriceIndicator';

interface OurSideChipsProps {
  inquiry: {
    id?: string | null;
    canonical_inquiry_id?: string | null;
    accepted_pricing_option_id?: string | null;
    purchase_price?: number | string | null;
    price_required?: boolean;
    coa_required?: boolean;
    sample_required?: boolean;
    agency_letter_required?: boolean;
    others_required?: boolean;
    price_sent_at?: string | null;
    coa_sent_at?: string | null;
    sample_sent_at?: string | null;
    agency_letter_sent_at?: string | null;
    others_sent_at?: string | null;
  };
  pricingOptions?: PurchasePriceIndicatorOption[];
  compact?: boolean;
  onMarkSent?: (type: 'price' | 'coa' | 'sample' | 'agency_letter' | 'others') => void;
  onEditRequirements?: () => void;
  documentTypes?: string[];
  onPreviewDocuments?: () => void;
}

export function OurSideChips({ inquiry, pricingOptions, compact = false, onMarkSent, onEditRequirements, documentTypes = [], onPreviewDocuments }: OurSideChipsProps) {
  const purchasePriceReceived = isPurchasePriceReceived(inquiry, pricingOptions);

  const requirements = [
    { type: 'price' as const, letter: 'P', required: inquiry.price_required ?? true, sent: inquiry.price_sent_at, label: 'Price' },
    { type: 'coa' as const, letter: 'C', required: inquiry.coa_required ?? true, sent: inquiry.coa_sent_at, label: 'COA' },
    { type: 'sample' as const, letter: 'S', required: inquiry.sample_required, sent: inquiry.sample_sent_at, label: 'Sample' },
    { type: 'agency_letter' as const, letter: 'A', required: inquiry.agency_letter_required, sent: inquiry.agency_letter_sent_at, label: 'Agency Letter' },
    { type: 'others' as const, letter: 'O', required: inquiry.others_required, sent: inquiry.others_sent_at, label: 'Others' },
  ];

  const anyRequired = requirements.some(r => r.required);

  // If nothing required at all, show neutral text/control (clickable when editable)
  if (!anyRequired) {
    return (
      <span
        onClick={onEditRequirements}
        className={`inline-flex items-center gap-1 text-[10.5px] text-slate-500 whitespace-nowrap ${
          onEditRequirements ? 'cursor-pointer hover:text-blue-600' : ''
        }`}
        title={onEditRequirements ? 'Click to set required documents' : undefined}
      >
        <span>{compact ? 'None' : 'Nothing required'}</span>
        {onPreviewDocuments && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onPreviewDocuments();
            }}
            className="no-compact inline-flex items-center justify-center w-4 h-4 rounded text-blue-600 hover:bg-blue-50 transition-colors"
            title={`Preview uploaded documents${documentTypes.length ? `: ${documentTypes.join(', ')}` : ''}`}
          >
            <Paperclip className="w-3 h-3" />
          </button>
        )}
      </span>
    );
  }

  // Always show 16px square letter buttons horizontally on a single line
  return (
    <div className="flex flex-nowrap gap-0.5 items-center whitespace-nowrap">
      {requirements.filter(r => r.required).map(req => {
        const isDone = req.type === 'price' ? purchasePriceReceived : Boolean(req.sent);
        const tooltip = req.type === 'price'
          ? `${req.label}${purchasePriceReceived ? (req.sent ? ' - Purchase price received & sent' : ' - Purchase price received') : ' - Purchase price pending'}`
          : `${req.label}${req.sent ? ' - Sent (Click to unmark)' : ' - Pending (Click to mark as sent)'}`;

        return (
          <button
            key={req.type}
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onMarkSent?.(req.type);
            }}
            disabled={!onMarkSent}
            className={`
              no-compact inline-flex items-center justify-center shrink-0
              w-4 h-4 rounded text-[9px] font-bold leading-none
              transition-colors duration-150
              ${isDone
                ? 'bg-green-100 text-green-700 hover:bg-green-200 cursor-pointer'
                : 'bg-red-100 text-red-700 hover:bg-red-200 cursor-pointer'
              }
              ${!onMarkSent ? 'cursor-default' : ''}
            `}
            title={tooltip}
          >
            {req.letter}
          </button>
        );
      })}
      {onPreviewDocuments && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onPreviewDocuments();
          }}
          className="no-compact inline-flex items-center justify-center shrink-0 w-4 h-4 rounded text-blue-600 hover:bg-blue-50 transition-colors"
          title={`Preview uploaded documents${documentTypes.length ? `: ${documentTypes.join(', ')}` : ''}`}
        >
          <Paperclip className="w-3 h-3" />
        </button>
      )}
    </div>
  );
}

function Minus({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <line x1="5" y1="12" x2="19" y2="12" />
    </svg>
  );
}

import { useId, useRef } from 'react';
import { Icon } from '../../components/icons';
import { useFocusScope } from '../focus/useFocusScope';
import type { PickerOption } from './dialogs';
import './dialogs.css';

/** The list that stands in for a native `<select>` drop-down. */
export function PickerOverlay({ title, options, value, onClose }: {
  title: string;
  options: readonly PickerOption[];
  value: string;
  onClose: (value: string | null) => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useFocusScope(root, { active: true, onDismiss: () => onClose(null) });
  const selected = options.findIndex((option) => option.value === value);
  return (
    <div className="hh-dialog-backdrop" onClick={() => onClose(null)}>
      <div ref={root} className="hh-dialog" role="dialog" aria-modal="true" aria-labelledby={title ? titleId : undefined}
        onClick={(event) => event.stopPropagation()}>
        {title && <p id={titleId} className="hh-picker-title">{title}</p>}
        <div className="hh-picker-list" role="listbox">
          {options.map((option, index) => [
            option.group && option.group !== options[index - 1]?.group
              && <div key={`group-${option.group}`} className="hh-picker-group">{option.group}</div>,
            <button key={index} type="button" role="option" aria-selected={index === selected} className="hh-picker-option"
              disabled={option.disabled} data-hh-autofocus={index === selected || undefined}
              onClick={() => onClose(option.value)}>
              {option.label}
              {index === selected && <Icon name="check" size={16} />}
            </button>,
          ])}
        </div>
      </div>
    </div>
  );
}

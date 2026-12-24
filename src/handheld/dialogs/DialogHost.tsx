import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useT } from '../../i18n/locale';
import { useFocusScope } from '../focus/useFocusScope';
import { closeOsk, openOsk } from '../osk/oskStore';
import { registerDialogHost, type DialogRequest } from './dialogs';
import { PickerOverlay } from './PickerOverlay';
import './dialogs.css';

type MessageRequest = Exclude<DialogRequest, { kind: 'pick' }>;

/** Resolve a request the way closing the browser's own dialog would. */
function cancel(request: DialogRequest): void {
  if (request.kind === 'confirm') request.resolve(false);
  else if (request.kind === 'alert') request.resolve();
  else request.resolve(null);
}

/** Shows confirmDialog, promptDialog, alertDialog and pickers, one at a time in the order they were asked. */
export function DialogHost() {
  const [queue, setQueue] = useState<readonly { id: number; request: DialogRequest }[]>([]);
  const lastId = useRef(0);
  const pending = useRef(new Set<DialogRequest>());
  useEffect(() => {
    const requests = pending.current;
    const unregister = registerDialogHost((request) => {
      requests.add(request);
      const id = lastId.current += 1;
      setQueue((current) => [...current, { id, request }]);
    });
    return () => {
      unregister();
      // Whoever is waiting must not wait forever.
      requests.forEach(cancel);
      requests.clear();
      setQueue([]);
    };
  }, []);
  const close = useCallback((request: DialogRequest, answer: () => void) => {
    if (!pending.current.delete(request)) return;
    setQueue((current) => current.filter((other) => other.request !== request));
    answer();
  }, []);

  if (!queue[0]) return null;
  const { id, request } = queue[0];
  return createPortal(
    request.kind === 'pick'
      ? <PickerOverlay key={id} title={request.text} options={request.options} value={request.value}
          onClose={(value) => close(request, () => request.resolve(value))} />
      : <MessageDialog key={id} request={request} close={close} />,
    document.body,
  );
}

function MessageDialog({ request, close }: {
  request: MessageRequest;
  close: (request: DialogRequest, answer: () => void) => void;
}) {
  const t = useT();
  const root = useRef<HTMLFormElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(request.kind === 'prompt' ? request.value : '');
  const dismiss = () => close(request, () => cancel(request));
  const accept = () => close(request, () => {
    if (request.kind === 'confirm') request.resolve(true);
    else if (request.kind === 'prompt') request.resolve(value);
    else request.resolve();
  });
  useFocusScope(root, { active: true, onDismiss: dismiss });
  useEffect(() => {
    if (!input.current) return;
    input.current.select();
    openOsk(input.current);
    return closeOsk;
  }, []);

  return (
    <div className="hh-dialog-backdrop" data-typing={request.kind === 'prompt' || undefined}>
      <form ref={root} className="hh-dialog" role={request.kind === 'prompt' ? 'dialog' : 'alertdialog'} aria-modal="true" aria-label={request.text}
        onSubmit={(event) => { event.preventDefault(); accept(); }}>
        <p className="hh-dialog-text">{request.text}</p>
        {request.kind === 'prompt' && (
          <input ref={input} data-hh-autofocus="" aria-label={request.text} value={value} onChange={(event) => setValue(event.target.value)} />
        )}
        <div className="hh-dialog-actions">
          {request.kind !== 'alert' && <button type="button" onClick={dismiss}>{t('取消')}</button>}
          <button type="submit" className="primary" data-hh-autofocus={request.kind === 'prompt' ? undefined : ''}>{t('确定')}</button>
        </div>
      </form>
    </div>
  );
}

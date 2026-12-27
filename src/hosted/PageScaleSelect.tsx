import { useState } from 'react';
import { select } from '../components/settings/settingsVendorPane.styles';
import { useT } from '../i18n/locale';
import { PAGE_SCALES, pageScale, setPageScale } from './pageScale';

export function PageScaleSelect() {
  const t = useT();
  const [scale, setScale] = useState(pageScale);
  return (
    <select aria-label={t('界面缩放')} value={scale} style={select} onChange={(event) => {
      const next = Number(event.target.value);
      setScale(next);
      void setPageScale(next);
    }}>
      {PAGE_SCALES.map((value) => <option key={value} value={value}>{`${Math.round(value * 100)}%`}</option>)}
    </select>
  );
}

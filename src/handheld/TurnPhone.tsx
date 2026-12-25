import { useT } from '../i18n/locale';

/** Covers the editor on a phone that is held upright, where no panel has room. handheld.css shows it. */
export function TurnPhone({ onHome }: { onHome?: () => void }) {
  const t = useT();
  return (
    <div className="hh-turn">
      <p>{t('请把手机横过来编辑。')}</p>
      <button type="button" className="hh-button" onClick={onHome}>{t('返回工程列表')}</button>
    </div>
  );
}

import { InfoCard, Row } from '../export/ExportDialogParts';
import { jianyingStoreHint } from '../export/jianyingDraftPreference';
import { useT } from '../i18n/locale';

/** A server cannot write into the draft folder of the person's computer, so it gives an archive and says where it belongs. */
export function JianyingArchiveTab({ windows }: { windows: boolean }) {
  const t = useT();
  const path = (app: 'JianyingPro' | 'CapCut') => <code style={{ alignSelf: 'center', overflowWrap: 'anywhere', userSelect: 'text' }}>{jianyingStoreHint(windows, app)}</code>;
  return (
    <>
      <InfoCard icon="video" title={t('生成剪映草稿')}
        text={t('服务器把视频、图片、音轨、字幕和动态图层连同素材打包成一个 ZIP，下载到这台电脑后即可用剪映或 CapCut 继续剪辑。')} />
      <p className="cc-export-footnote">{t('下载后解压 ZIP，把里面的整个草稿文件夹移动到下面的草稿目录，然后重新启动软件。如果在软件设置中改过草稿位置，请使用那个目录。')}</p>
      <Row label="CapCut">{path('CapCut')}</Row>
      <Row label={t('剪映')}>{path('JianyingPro')}</Row>
      <p className="cc-export-footnote">
        {t('剪映 6.0 起草稿文件已加密，本工具生成明文草稿，建议使用剪映 5.9.0 或更早版本打开；CapCut 国际版不受此限制。')}
      </p>
      <p className="cc-export-footnote">
        {t('草稿中的素材不使用固定路径，因此应能在任何电脑上打开；但这一点尚未用剪映或 CapCut 本身验证过。如果素材显示为离线，请在软件中重新链接到草稿的 assets 文件夹。')}
      </p>
    </>
  );
}

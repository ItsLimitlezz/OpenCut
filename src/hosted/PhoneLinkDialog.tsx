import { Icon } from '../components/icons';
import { promptDialog } from '../handheld/dialogs/dialogs';
import { useT } from '../i18n/locale';
import '../media/mobile-upload.css';
import { useQrDataUrl } from '../media/useQrDataUrl';
import { openProjectId } from './availability';
import { useDialogKeyboard } from './dialogKeyboard';

/** For the pictures and videos on a phone: it opens the project of this server like any other device, with a login. */
export function PhoneLinkDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const dialogRef = useDialogKeyboard(onClose);
  const url = `${location.origin}/#/editor/${encodeURIComponent(openProjectId())}`;
  const { dataUrl, error } = useQrDataUrl(url);
  const copy = () => {
    void navigator.clipboard.writeText(url).catch(() => promptDialog(t('复制失败，请手动复制链接'), url));
  };
  return (
    <div className="cc-modal-backdrop" onClick={onClose}>
      <div ref={dialogRef} className="cc-mobile-upload-dialog cc-hosted-touch" role="dialog" aria-modal="true" aria-label={t('手机传素材')} tabIndex={-1}
        style={{ outline: 'none' }} onClick={(event) => event.stopPropagation()}>
        <header>
          <strong>{t('手机传素材')}</strong>
          <button type="button" aria-label={t('关闭')} onClick={onClose}><Icon name="x" size={18} /></button>
        </header>
        <div className="cc-mobile-upload-body">
          <div className="cc-mobile-upload-qr">
            {dataUrl ? <img src={dataUrl} alt={t('此项目地址的二维码')} /> : <span>{t(error ? '二维码生成失败，请复制链接' : '正在生成二维码…')}</span>}
          </div>
          <div className="cc-mobile-upload-instructions">
            <ol>
              <li>{t('用手机相机扫描二维码，此项目会在手机浏览器中打开。')}</li>
              <li>{t('用你的账户登录，然后点“接手编辑”。')}</li>
              <li>{t('在“我的素材”中点“上传素材”，选择照片或视频。')}</li>
              <li>{t('上传完成后，在这里再次点“接手编辑”。')}</li>
            </ol>
            <div className="cc-mobile-upload-link"><code>{url}</code><button type="button" onClick={copy}>{t('复制链接')}</button></div>
            <p>{t('手机必须能访问此服务器的地址。如果手机提示连接不安全，请先在手机上安装服务器的证书。')}</p>
          </div>
        </div>
      </div>
    </div>
  );
}

import { useEffect, useId, useRef, useState } from 'react';
import type { LinkChoice, LinkQuality } from '../../shared/link-import';
import { onOwnMachine } from '../hosted/availability';
import { useT } from '../i18n/locale';
import { lengthText, linkProblemText, mayHelpToUpdate, sizeText } from './linkImport';
import type { LinkStep, PagePreview, useLinkImport } from './useLinkImport';

const QUALITY_NAMES: Record<LinkQuality, string> = { best: '最佳画质', '1080p': '1080p', '720p': '720p', audio: '仅声音' };

type LinkImport = ReturnType<typeof useLinkImport>;

function stepText(t: ReturnType<typeof useT>, step: LinkStep, phase?: string): string {
  if (phase === 'tool' && step !== 'update') return t('首次使用，正在获取 yt-dlp…');
  switch (step) {
    case 'update': return t('正在更新 yt-dlp…');
    case 'download': return phase === 'finish' ? t('正在合并画面和声音…') : t('正在下载…');
    case 'store': return t('正在添加到素材库…');
    default: return t('正在查看链接…');
  }
}

function Progress({ link }: { link: LinkImport }) {
  const t = useT();
  const { step, progress } = link;
  const ratio = progress?.phase === 'finish' ? undefined : progress?.ratio;
  const percent = ratio === undefined ? undefined : Math.round(ratio * 100);
  const text = stepText(t, step, progress?.phase);
  return (
    <div className="cc-link-progress">
      <span role="status">{text}</span>
      <span>{[percent === undefined ? '' : `${percent}%`, progress?.bytes ? sizeText(progress.bytes) : ''].filter(Boolean).join(' · ')}</span>
      <progress max={1} value={ratio} aria-label={text} />
      {link.canStop && <button type="button" onClick={link.stop}>{t('取消')}</button>}
      {step === 'store' && <p>{t('你可以关闭此窗口，处理会继续进行。')}</p>}
    </div>
  );
}

/** What the person chose for the last page, or else what needs no conversion, where this page has it. */
const qualityFor = (choices: readonly LinkChoice[], wanted: LinkQuality): LinkQuality => (
  (choices.find(({ quality }) => quality === wanted) ?? choices[0])?.quality ?? 'best');

interface PageProps { page: PagePreview; quality: LinkQuality; onQuality: (quality: LinkQuality) => void; link: LinkImport }

function Page({ page, quality, onQuality, link }: PageProps) {
  const t = useT();
  const group = useId();
  const choices = useRef<HTMLFieldSetElement>(null);
  // The button that led here is gone.
  useEffect(() => { choices.current?.querySelector<HTMLInputElement>('input:checked')?.focus(); }, []);
  return (
    <>
      <div className="cc-link-page">
        {page.thumbnail && <img src={page.thumbnail} alt="" />}
        <div>
          <strong>{page.title}</strong>
          <span>{[page.site, page.durationSeconds ? lengthText(page.durationSeconds) : ''].filter(Boolean).join(' · ')}</span>
        </div>
      </div>
      <fieldset ref={choices} disabled={link.isBusy}>
        <legend><span>{t('画质')}</span></legend>
        {page.choices.map((choice) => (
          <label key={choice.quality}>
            <input type="radio" name={group} value={choice.quality} checked={quality === choice.quality} onChange={() => onQuality(choice.quality)} />
            <span>{t(QUALITY_NAMES[choice.quality])}{choice.quality === 'best' && choice.height ? ` (${choice.height}p)` : ''}</span>
            <small>{choice.bytes ? t('约 {size}', { size: sizeText(choice.bytes) }) : ''}</small>
          </label>
        ))}
      </fieldset>
      {!link.isBusy && (
        <div className="cc-link-actions">
          <button type="button" onClick={link.back}>{t('返回')}</button>
          <button type="submit">{t('下载并导入')}</button>
        </div>
      )}
    </>
  );
}

function Tool({ link }: { link: LinkImport }) {
  const t = useT();
  const { tool, updated, isBusy, error } = link;
  // Its place is kept, so that nothing below moves while somebody points at it.
  if (!tool) return <div className="cc-link-tool" />;
  const name = tool.version ? `yt-dlp ${tool.version}` : 'yt-dlp';
  return (
    <div className="cc-link-tool">
      <span role="status">{updated === 'new' ? t('{name} 已安装。请重试。', { name }) : updated === 'same' ? t('{name} 已是最新版本。', { name }) : name}</span>
      {tool.canUpdate && !isBusy && !updated && (
        <button type="button" className={mayHelpToUpdate(error) ? 'cc-link-main' : undefined} onClick={() => void link.update()}>{t('更新 yt-dlp')}</button>
      )}
    </div>
  );
}

/** Where a link is pasted: to a media file, or to the page of a video. */
export function LinkImportForm({ link }: { link: LinkImport }) {
  const t = useT();
  const id = useId();
  const [url, setUrl] = useState('');
  const [wanted, setWanted] = useState<LinkQuality>('1080p');
  const { page, error, isBusy } = link;
  const quality = page ? qualityFor(page.preview.choices, wanted) : wanted;
  const submit = () => {
    if (page) void link.download(quality);
    else if (url.trim()) void link.look(url);
  };
  return (
    <form onSubmit={(event) => { event.preventDefault(); submit(); }}>
      {page ? <Page page={page.preview} quality={quality} onQuality={setWanted} link={link} /> : (
        <>
          <label htmlFor={id}>{t('视频页面或媒体文件的链接')}</label>
          <input id={id} type="url" inputMode="url" placeholder="https://…" autoComplete="off" spellCheck={false} data-hh-autofocus=""
            value={url} onChange={(event) => setUrl(event.target.value)} disabled={isBusy} />
          <p>{t('支持 YouTube 和许多其他网站。')}{onOwnMachine() && ` ${t('媒体文件的直链需要允许跨域读取，最大 512 MB。')}`}</p>
        </>
      )}
      <p>{t('请只下载你拥有或有权使用的内容。')}</p>
      {isBusy && <Progress link={link} />}
      {error !== null && <p role="alert">{linkProblemText(error)}</p>}
      {!page && !isBusy && <button type="submit" disabled={!url.trim()}>{t('继续')}</button>}
      <Tool link={link} />
    </form>
  );
}

import { useEffect, useState } from 'react';
import type { CreatedAgentKey } from '../../shared/agent-keys';
import { Icon } from '../components/icons';
import { folderBtn } from '../components/exportHistoryView';
import { useT } from '../i18n/locale';
import { theme } from '../theme';
import { Choices } from './AgentKeyForm';
import { serverCertificate } from './agentKeys';
import { type AgentProgram, type AgentSystem, likelySystem, SERVER_NAME, setupSteps, type SetupStep } from './agentSetup';
import { NoteButton } from './notes';

const PROGRAMS: Readonly<Record<Exclude<AgentProgram, 'other'>, string>> = { claude: 'Claude Code', codex: 'Codex', cursor: 'Cursor' };
const SYSTEMS: Readonly<Record<AgentSystem, string>> = { windows: 'Windows', macos: 'macOS', linux: 'Linux' };

function CodeBlock({ code }: { code: string }) {
  const t = useT();
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copy = () => navigator.clipboard.writeText(code).then(() => setState('copied'), () => setState('failed'));
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'flex-start' }}>
      <pre style={block}>{code}</pre>
      <button type="button" onClick={() => void copy()} style={folderBtn}>
        <Icon name={state === 'copied' ? 'check' : 'copy'} size={13} />{state === 'copied' ? t('已复制') : t('复制文字')}
      </button>
      {state === 'failed' && <span role="alert" style={{ ...text, color: theme.danger }}>{t('无法复制。请选中上面的文字后手动复制。')}</span>}
    </div>
  );
}

function stepText(t: ReturnType<typeof useT>, { kind, file = '' }: SetupStep, program: AgentProgram, system: AgentSystem): string {
  switch (kind) {
    case 'trust': return system === 'windows'
      ? t('让你的电脑信任此服务器的证书。打开 PowerShell，粘贴以下内容并按回车：')
      : t('让你的电脑信任此服务器的证书。打开终端，粘贴以下内容并按回车：');
    case 'connect': return t('在终端窗口中粘贴以下内容并按回车（Windows 上使用 PowerShell）：');
    case 'file': return program === 'codex'
      ? t('把以下内容添加到文件 {file} 的末尾。如果文件不存在，请新建：', { file })
      : t('把以下内容写入文件 {file}。如果文件已有内容，只需把其中的条目加入“mcpServers”：', { file });
    case 'values': return t('在你的程序中添加一个 HTTP（Streamable HTTP）类型的 MCP 服务器，使用此地址和此标头：');
    case 'check': return t('检查是否成功。列表中应显示 openchatcut-server：');
  }
}

/** The key, once, inside of what has to be typed on the other computer. */
export function AgentKeySetup({ created: { key, token }, onDone }: { created: CreatedAgentKey; onDone: () => void }) {
  const t = useT();
  const [program, setProgram] = useState<AgentProgram>('claude');
  const [system, setSystem] = useState<AgentSystem>(() => likelySystem(navigator.userAgent));
  const [certificate, setCertificate] = useState<string | null>();
  const [isUnknown, setUnknown] = useState(false);
  const look = () => {
    setUnknown(false);
    serverCertificate().then(setCertificate, () => { setCertificate(null); setUnknown(true); });
  };
  useEffect(look, []);
  const steps = certificate === undefined ? [] : setupSteps({ origin: window.location.origin, token, program, system, certificate });
  return (
    <>
      <p role="status" style={{ ...text, color: theme.text, fontWeight: 600 }}>{t('密钥“{name}”已创建。它只在此刻显示一次。', { name: key.name })}</p>
      <p style={text}>{t('请像对待密码一样对待以下内容：谁拥有它，谁就能以你的名义工作。请不要把它发给任何人。')}</p>
      <div data-first><Choices label={t('程序')} values={[...Object.keys(PROGRAMS), 'other'] as AgentProgram[]} chosen={program} nameOf={(value) => (value === 'other' ? t('其他程序') : PROGRAMS[value])} onChoose={setProgram} /></div>
      <Choices label={t('你电脑的系统')} values={Object.keys(SYSTEMS) as AgentSystem[]} chosen={system} nameOf={(value) => SYSTEMS[value]} onChoose={setSystem} />
      {program !== 'other' && <p style={text}>{t('在你自己的电脑上，先安装 {program} 并登录你自己的账户。然后按以下步骤操作。', { program: PROGRAMS[program] })}</p>}
      {certificate === undefined && <p style={text}>{t('加载中…')}</p>}
      {isUnknown && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <p role="alert" style={{ ...text, color: theme.danger }}>{t('无法读取此服务器的证书。如果连接时出现证书错误，请重试。')}</p>
          <NoteButton onClick={look}>{t('重试')}</NoteButton>
        </div>
      )}
      <ol style={{ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 14 }}>
        {steps.map((step, index) => (
          <li key={step.kind} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span style={{ ...text, color: theme.text }}>{index + 1}. {stepText(t, step, program, system)}</span>
            {step.kind === 'trust' && <span style={text}>{t('这只对开发工具生效，不会改变浏览器。如果你的公司已经设置了 NODE_EXTRA_CA_CERTS，请把证书添加到那个文件中。')}</span>}
            <CodeBlock code={step.code} />
            {step.kind === 'connect' && <span style={text}>{t('如果提示该名称已存在，请先运行：')} claude mcp remove --scope user {SERVER_NAME}</span>}
          </li>
        ))}
      </ol>
      {program !== 'other' && <p style={text}>{t('最后完全退出并重新打开 {program}，然后对它说：“列出我的 OpenChatCut 工程”。', { program: PROGRAMS[program] })}</p>}
      <div style={{ display: 'flex', justifyContent: 'flex-end' }}><NoteButton isMain onClick={onDone}>{t('我已保存，完成')}</NoteButton></div>
    </>
  );
}

const text: React.CSSProperties = { margin: 0, fontSize: 12.5, lineHeight: 1.5, color: theme.textDim };
const block: React.CSSProperties = {
  margin: 0, width: '100%', boxSizing: 'border-box', maxHeight: 180, overflow: 'auto', padding: '8px 10px', fontSize: 11.5, lineHeight: 1.5,
  borderRadius: 4, userSelect: 'text', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
  fontFamily: 'Geist Mono, ui-monospace, SFMono-Regular, Menlo, monospace',
  background: theme.panelAlt, border: `0.5px solid ${theme.border}`, color: theme.text,
};

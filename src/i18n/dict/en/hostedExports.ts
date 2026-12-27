// EN dictionary: exports that the server makes for the hosted editor (key = Chinese original text).
export default {
  '逐个渲染带透明通道的文件，方便在其他工程中复用；多个动态图层会打包成一个 ZIP。': 'Renders each one with transparency, to use it in other projects. Several of them come as one ZIP.',
  '服务器正在渲染，完成后会自动下载。进度显示在“导出”窗口中。': 'The server is rendering it and the download starts by itself. The Export window shows the progress.',
  '质量检查': 'Quality check',
  '剪映': 'JianYing',
  '服务器把视频、图片、音轨、字幕和动态图层连同素材打包成一个 ZIP，下载到这台电脑后即可用剪映或 CapCut 继续剪辑。': 'The server puts videos, pictures, audio, captions and motion graphics with their media into one ZIP. Download it to this computer and go on editing in JianYing or CapCut.',
  '下载后解压 ZIP，把里面的整个草稿文件夹移动到下面的草稿目录，然后重新启动软件。如果在软件设置中改过草稿位置，请使用那个目录。': 'Unpack the ZIP and move the whole draft folder in it to the draft folder below, then restart the program. If you moved your drafts in its settings, use that folder.',
  '草稿中的素材不使用固定路径，因此应能在任何电脑上打开；但这一点尚未用剪映或 CapCut 本身验证过。如果素材显示为离线，请在软件中重新链接到草稿的 assets 文件夹。': 'The draft names its media without fixed paths, so it should open on any computer. This has not been tried in JianYing or CapCut itself yet. If media shows as offline, link it again to the assets folder of the draft.',
} as Record<string, string>;

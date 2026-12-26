// IT dictionary: exports that the server makes for the hosted editor (key = Chinese original text).
export default {
  '逐个渲染带透明通道的文件，方便在其他工程中复用；多个动态图层会打包成一个 ZIP。': 'Esegue il rendering di ciascuno con trasparenza, per riutilizzarlo in altri progetti. Se sono più di uno, arrivano in un unico ZIP.',
  '服务器正在渲染，完成后会自动下载。进度显示在“导出”窗口中。': 'Il server sta eseguendo il rendering e il download partirà da solo. La finestra Esporta mostra l’avanzamento.',
  '质量检查': 'Controllo qualità',
  '剪映': 'JianYing',
  '服务器把视频、图片、音轨、字幕和动态图层连同素材打包成一个 ZIP，下载到这台电脑后即可用剪映或 CapCut 继续剪辑。': 'Il server raccoglie video, immagini, audio, sottotitoli e grafiche animate con i relativi file in un unico ZIP. Scaricalo su questo computer e continua il montaggio in JianYing o CapCut.',
  '下载后解压 ZIP，把里面的整个草稿文件夹移动到下面的草稿目录，然后重新启动软件。如果在软件设置中改过草稿位置，请使用那个目录。': 'Estrai lo ZIP e sposta l’intera cartella della bozza nella cartella delle bozze indicata sotto, poi riavvia il programma. Se hai spostato le bozze nelle impostazioni, usa quella cartella.',
  '草稿中的素材不使用固定路径，因此应能在任何电脑上打开；但这一点尚未用剪映或 CapCut 本身验证过。如果素材显示为离线，请在软件中重新链接到草稿的 assets 文件夹。': 'La bozza indica i file senza percorsi fissi, quindi dovrebbe aprirsi su qualsiasi computer. Non è però ancora stato provato con JianYing o CapCut. Se i file risultano offline, ricollegali alla cartella assets della bozza.',
} as Record<string, string>;

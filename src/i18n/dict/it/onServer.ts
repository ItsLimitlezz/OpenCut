// What these texts say instead when the page belongs to a server: see dictRegistry.ts.
export default {
  '尚未安装所需模型包。请在本地 AI 设置中分别下载节拍与音乐语义模型；这里不会自动下载。':
    'I modelli necessari non sono stati scaricati. Scarica il modello del ritmo e quello della semantica musicale in Impostazioni → Modelli locali. Da qui non viene scaricato nulla.',
  '在本机分析节拍、结构和音乐语义。音频不会上传。': 'Il tuo browser analizza ritmo, struttura e significato musicale. Nessun servizio di IA riceve l\'audio.',
  '需要先在本地 AI 设置中单独下载模型包；开启此选项不会自动下载。': 'Prima scarica i modelli in Impostazioni → Modelli locali. Attivando questa opzione non viene scaricato nulla.',
  '精度最高但体积大；浏览器端 wasm 内存吃紧，桌面端本地推理体验最佳。': 'Massima precisione, ma grande: il browser ha bisogno di molta memoria.',
  '多语言精度最强；浏览器端较慢，桌面端本地推理体验最佳。': 'Il più preciso in molte lingue, ma lento nel browser.',
  '在本机生成画面与中文文本向量，用于语义检索和重复镜头检测。': 'Funziona nel tuo browser per cercare immagini in base al significato e trovare riprese doppie.',
  '本地转写模型尚未下载：它免费、可离线使用，无需 API Key。':
    'Nessun modello di trascrizione è stato ancora scaricato. È gratuito e non richiede chiavi API: il server conserva il modello, il lavoro lo fa il tuo browser.',
  '为避免覆盖已保存的内容，已停止打开该工程。数据仍保留在本机存储中，可稍后重试。':
    'L\'apertura è stata interrotta per non sovrascrivere il lavoro salvato. È ancora sul server. Riprova tra poco.',
  '编辑器需要通过 localhost 或 HTTPS 访问': 'L\'editor richiede un indirizzo sicuro (https)',
  '当前地址不是浏览器认可的安全上下文，编辑器依赖的 Web Crypto、WebCodecs 视频解码和剪贴板等能力在这里被禁用。请在运行 OpenChatCut 的电脑上打开 http://localhost 或 http://127.0.0.1，或通过 HTTPS 提供服务。':
    'A questo indirizzo il browser disattiva ciò che serve all\'editor, come la riproduzione dei video e gli appunti. Apri l\'indirizzo del server che inizia con https://. Lo conosce chi gestisce il server.',
  '本机抽样分析，仅做小幅亮度、对比和饱和度修正，不添加创意 LUT。':
    'Il server esamina alcuni campioni della clip e applica solo piccole correzioni di luminosità, contrasto e saturazione. Non aggiunge LUT creative.',
  '用本机 ffmpeg 频谱降噪，保留原轨': 'Il server riduce il rumore con ffmpeg. La traccia originale viene conservata.',
  '本地音乐分析模型未安装，素材卡片暂不显示分析入口。在 设置 → 本地 AI 中安装「节拍」与「音乐语义」模型包后即可分析。':
    'I modelli per l\'analisi musicale non sono stati scaricati, quindi le schede non possono offrirla. Scarica “Rhythm” e “Music Semantics” in Impostazioni → Modelli locali.',
  '本地语义搜索': 'Ricerca semantica',
  '素材不会上传': 'Nessun servizio di IA riceve i tuoi media',
  '本地索引': 'Indice',
  '索引和搜索都在本机完成，素材不会上传，不影响未启用时的编辑器。':
    'Il tuo browser crea l\'indice e vi cerca. Nessun servizio di IA riceve i tuoi media e non succede nulla finché non lo attivi.',
  '首次使用需要下载可选模型包（约 178MB）。模型在本机运行，素材不会上传。': 'Il server scarica prima un modello (circa 178 MB), una volta per tutti. Poi funziona nel tuo browser.',
  '当前环境不支持安全的媒体哈希': 'A questo indirizzo il browser non può controllare i file multimediali. Apri l\'indirizzo del server che inizia con https://.',
  '导出时内存不足。请关闭其他程序、缩短导出范围或降低分辨率后重试；若仍失败，重启应用后再试。':
    'Il server ha esaurito la memoria. Riprova quando nessun altro sta esportando, con un intervallo più breve o una risoluzione più bassa.',
  '本机连不上该服务（可能需代理）': 'il server non riesce a raggiungere il servizio; potrebbe servire un proxy',
  '本机连不上该服务（可能需代理），不代表 Key 错误': 'il server non riesce a raggiungere il servizio; potrebbe servire un proxy. La chiave potrebbe essere corretta',
  '尚未填写代理地址，且未检测到系统代理环境变量': 'Nessun indirizzo proxy inserito e il server non ne ha uno nella sua configurazione',
  '请在 本地模型 → 本地转写 下载（缓存目录 {path}）': 'scaricane uno in Modelli locali → Trascrizione locale',
  '{provider} is not configured. Set {key} in .env.local or 设置面板.': '{provider} non è configurato. Inserisci {key} nelle impostazioni.',
  '保存在本机，可跨工程使用。': 'Conservata sul server per te. Puoi usarla in tutti i tuoi progetti.',
  '本机的商品、组合与图片将被删除。已填入工程的内容保留。': 'Il prodotto, i suoi set e le foto vengono eliminati dal server. Ciò che i progetti usano già rimane.',
  '无法读取或保存资料，请检查本地存储空间。': 'Impossibile leggere o salvare i prodotti. Controlla la connessione al server.',
  '仅检查本地配置，不调用付费接口。': 'Controlla solo le impostazioni. Non effettua richieste a pagamento.',
  '无法读取配置（dev 服务未就绪？）': 'Impossibile caricare le impostazioni. Controlla la connessione al server, poi riapri questa finestra.',
  '本地模型（免费 · 离线）': 'Modello locale (gratuito, nel browser)',
  '转写在本机完成：免费、离线、素材不出本机。模型需先下载，下载与删除在 本地模型 → 本地转写 页（点下方按钮前往）。自动选择设备优势后端：WebGPU 不可用时回退 CPU。本地转写不含说话人分离（全部归为同一位说话人）。':
    'La trascrizione avviene nel tuo browser: è gratuita e nessun servizio di IA riceve l\'audio. Il server scarica prima il modello, una volta per tutti. Il pulsante qui sotto apre la pagina relativa. È più veloce in un browser con WebGPU, più lenta senza. Non distingue le persone che parlano.',
  '云端隔离 Linux 沙箱，不触碰本机文件。Agent 用它跑 run_code：ffprobe 探测素材时长 / 尺寸编码、ffmpeg 转码 / 抽帧 / 加工音视频、执行 node / python 技能脚本，结果回传后由本地工具应用到时间线。未配置只影响这些工具，剪辑与预览不受影响。':
    'Un computer Linux separato nel cloud, lontano dai file del tuo server. L\'Agent vi esegue codice: ffprobe per misurare i media, ffmpeg per convertirli o estrarre fotogrammi e gli script delle skill in node o python. I risultati tornano nella timeline. Senza di esso mancano solo questi strumenti. Montaggio e anteprima funzionano normalmente.',
  '素材进入媒体池后是否立即转写。本地 Whisper 免费且在本机运行；云端付费供应商建议保持关闭或手动转写。':
    'Se trascrivere i media appena qualcuno li aggiunge. Il modello locale è gratuito e funziona nel browser che aggiunge i media. I fornitori cloud sono a pagamento: meglio avviarli a mano.',
  '仅本地引擎（免费）': 'Solo nel browser (gratuito)',
  '国内网络访问海外模型（Gemini / OpenAI / Anthropic / Mistral 等）失败时，可在此填写本地代理地址（如 http://127.0.0.1:7890）。留空则使用系统环境变量（HTTPS_PROXY / HTTP_PROXY）。生效范围：Agent 模型、AI 生成、模型下载、R2 云同步。':
    'Per un server che non può raggiungere direttamente i servizi di IA. Inserisci l\'indirizzo di un proxy raggiungibile dal server, ad esempio http://192.168.1.10:7890. 127.0.0.1 indicherebbe il server stesso, non il tuo computer. Lascia vuoto se il server non ne ha bisogno. Vale per i modelli dell\'Agent, la generazione IA e il download dei modelli.',
  '本地转写、节拍与音乐分析、画面语义搜索。模型按需安装，数据不出本机。':
    'Trascrizione, analisi di ritmo e musica e ricerca in base a ciò che si vede. Il server scarica ogni modello una sola volta, per tutti. I modelli funzionano poi nel browser di chi li usa e nessun servizio di IA riceve i media.',
  '使用 GitHub Copilot 订阅：官方 Copilot CLI 管理登录与凭据（终端运行 copilot login），OpenChatCut 通过 Copilot SDK 直接驱动编辑工具，不会读取或显示凭据。会话状态隔离在 ~/.openchatcut/copilot，不影响你自己的 ~/.copilot。':
    'Usa un abbonamento GitHub Copilot. Copilot è già sul server. Accedi una volta con il suo programma, in un terminale del server. Questa app non vede mai la tua password o il token. La chat di ogni amministratore usa poi questo account.',
  '正在读取本机 Copilot 运行时状态。': 'Richiesta a Copilot sul server.',
  '安装后重试：npm i -g @github/copilot（或 brew install copilot）。':
    'Questo server non include Copilot. Chi gestisce il server può installarlo lì: npm i -g @github/copilot',
  '在终端运行 copilot update 后重试。': 'Copilot è incluso nel server. Aggiorna il server per averne uno più recente.',
  '在终端运行 copilot login 完成登录后点击刷新。':
    'Esegui copilot login in un terminale del server. Apri il link mostrato, inserisci il codice e accedi. Poi fai clic su “Aggiorna stato”.',
  '请确认开发服务正在运行后重试。': 'Riprova tra poco. Se il problema continua, riavvia il server.',
  '无法连接 Copilot 服务，请确认开发服务正在运行。': 'Il server non risponde su Copilot. Controlla la connessione al server.',
  '本地模型按需安装，索引、转写和分析都在本机完成。': 'Il server scarica un modello quando lo richiedi, una volta per tutti. Poi funziona nel tuo browser.',
  '按画面内容搜索素材的本地向量模型（约 178MB）。模型在本机运行，素材不会上传。':
    'Trova i media in base a ciò che mostrano (circa 178 MB). Funziona nel tuo browser e nessun servizio di IA riceve i tuoi media.',
  '模型按需下载到本机，不随应用打包。首次使用或下载模型时自动加速下载。':
    'I modelli vengono scaricati sul server quando lo richiedi, una volta per tutti. Il tuo browser carica il modello da lì.',
  '模型不会自动安装。安装后，节拍与音乐语义分析只在本机运行。': 'Nessun modello viene scaricato senza richiesta. L\'analisi avviene poi solo nel tuo browser.',
  '本地分析节拍、下拍、速度、拍号与节拍能量。': 'Trova battiti, battiti forti, tempo, metro ed energia dei battiti.',
  '在本机生成音乐语义向量，用于检索与相似度匹配。': 'Descrive la musica in base al significato, per cercarla e trovare brani simili.',
  '选择一个本机视频片段后进行运动跟踪': 'Seleziona una clip video per usare il tracciamento del movimento',
  '本机分析，不上传素材': 'Lo fanno il server e il tuo browser. Nessun altro servizio riceve i media.',
  '场景检测只支持已经保存到本机素材库的视频': 'Il rilevamento delle scene richiede un video già caricato completamente',
  '本地转写模型 {model} 尚未下载：桌面引擎需要的 whisper.cpp 模型文件（GGML）和浏览器引擎需要的 ONNX 模型文件都未就绪。请到 设置 → 本地模型 → 本地转写 下载该模型后再试。':
    'Il modello di trascrizione {model} non è stato scaricato. Scaricalo in Impostazioni → Modelli locali → Trascrizione locale, poi riprova.',
  '本地转写模型 {model} 的浏览器引擎文件（ONNX）未下载完整或校验失败。请到 设置 → 本地模型 → 本地转写 下载该模型后再试。':
    'Il modello di trascrizione {model} non è completo sul server oppure un suo file è danneggiato. Scaricalo di nuovo in Impostazioni → Modelli locali → Trascrizione locale.',
  '本地转写模型 {model} 超出了浏览器引擎（wasm）的内存上限。请到 设置 → 本地模型 → 本地转写 改选更小的模型（Base / Small），或改用桌面版，由没有此限制的 whisper.cpp 原生运行。':
    'Il modello di trascrizione {model} richiede più memoria di quella disponibile nel browser. Scegli un modello più piccolo (Base o Small) in Impostazioni → Modelli locali → Trascrizione locale, oppure un fornitore cloud.',
  '多语言词级转写 · 本地模型 · 该轨共 {n} 段会逐段转写（免费、离线、素材不出本机）。转写后可点词删减（删词=剪音频）。':
    'Il tuo browser trascrive ogni parola, in molte lingue. Elabora una alla volta tutte le {n} clip di questa traccia, gratis, e nessun servizio di IA riceve l\'audio. Poi fai clic sulle parole per tagliarle: eliminare una parola taglia l\'audio.',
  '内置 Agent 可使用 Anthropic API Key，也可以在下方「Anthropic · Claude Code」页用 Claude 订阅登录（无需 API Key）。独立运行的 Claude Code 会话也可以通过「外部 Agent 接入 (MCP)」驱动 OpenChatCut。':
    'Inserisci qui una chiave API di Anthropic. Se hai un abbonamento Claude, usa invece la pagina “Anthropic · Claude Code”: non serve alcuna chiave.',
  '使用 xAI 订阅会话（SuperGrok / X Premium+，优先）或 LLM_XAI_API_KEY 生成图片。文生图：最多 4 张，1K / 2K。':
    'Crea immagini con la chiave API di xAI inserita nella pagina “xAI” dei modelli dell’Agent. Da testo a immagine: fino a 4 immagini, 1K / 2K.',
  '使用 xAI 订阅会话（SuperGrok / X Premium+，优先）或 LLM_XAI_API_KEY 生成视频。文生视频：1–15 秒，自带音轨，480p / 720p / 1080p。':
    'Crea video con la chiave API di xAI inserita nella pagina “xAI” dei modelli dell’Agent. Da testo a video: 1–15 secondi, con audio, 480p / 720p / 1080p.',
  '例如 http://127.0.0.1:7890': 'es. http://192.168.1.10:7890',
  '启用后，Agent 的删除静音用本机 Silero VAD 判定语音区间，只删除确认无人说话的片段；关闭时不执行删除。模型随应用内置，无需下载。':
    'Se è attivo, l’Agent rimuove i silenzi. Un modello nel tuo browser trova dove qualcuno parla e vengono eliminate solo le parti senza voce. Se è disattivato, non viene eliminato alcun silenzio. Il modello è già sul server.',
};

// What these texts say instead when the page belongs to a server: see dictRegistry.ts.
export default {
  '尚未安装所需模型包。请在本地 AI 设置中分别下载节拍与音乐语义模型；这里不会自动下载。':
    'The models for this are not downloaded. Get the rhythm and the music semantics model under Settings → Local models. Nothing is downloaded from here.',
  '在本机分析节拍、结构和音乐语义。音频不会上传。': 'Your browser analyzes rhythm, structure and musical meaning. No AI service gets the audio.',
  '需要先在本地 AI 设置中单独下载模型包；开启此选项不会自动下载。': 'First download the models under Settings → Local models. Turning this on downloads nothing.',
  '精度最高但体积大；浏览器端 wasm 内存吃紧，桌面端本地推理体验最佳。': 'Highest accuracy, but large: your browser needs a lot of memory for it.',
  '多语言精度最强；浏览器端较慢，桌面端本地推理体验最佳。': 'Most accurate in many languages, but slow in the browser.',
  '在本机生成画面与中文文本向量，用于语义检索和重复镜头检测。': 'Runs in your browser to search pictures by meaning and to find duplicate shots.',
  '本地转写模型尚未下载：它免费、可离线使用，无需 API Key。':
    'No transcription model is downloaded yet. It is free and needs no API key: the server keeps the model, your browser does the work.',
  '为避免覆盖已保存的内容，已停止打开该工程。数据仍保留在本机存储中，可稍后重试。':
    'Opening was stopped so that your saved work is not overwritten. It is still on the server. Try again shortly.',
  '编辑器需要通过 localhost 或 HTTPS 访问': 'The editor needs a secure address (https)',
  '当前地址不是浏览器认可的安全上下文，编辑器依赖的 Web Crypto、WebCodecs 视频解码和剪贴板等能力在这里被禁用。请在运行 OpenChatCut 的电脑上打开 http://localhost 或 http://127.0.0.1，或通过 HTTPS 提供服务。':
    'At this address the browser switches off what the editor needs, such as playing video and the clipboard. Open the address of your server that begins with https://. Whoever runs the server knows it.',
  '本机抽样分析，仅做小幅亮度、对比和饱和度修正，不添加创意 LUT。':
    'The server looks at samples of the clip and makes only small corrections of brightness, contrast and saturation. It adds no creative LUT.',
  '用本机 ffmpeg 频谱降噪，保留原轨': 'The server removes the noise with ffmpeg. The original track is kept.',
  '本地音乐分析模型未安装，素材卡片暂不显示分析入口。在 设置 → 本地 AI 中安装「节拍」与「音乐语义」模型包后即可分析。':
    'The models for music analysis are not downloaded, so the cards cannot offer it. Get “Rhythm” and “Music Semantics” under Settings → Local models.',
  '本地语义搜索': 'Semantic search',
  '素材不会上传': 'No AI service gets your media',
  '本地索引': 'Index',
  '索引和搜索都在本机完成，素材不会上传，不影响未启用时的编辑器。':
    'Your browser builds the index and searches it. No AI service gets your media, and nothing happens until you turn it on.',
  '首次使用需要下载可选模型包（约 178MB）。模型在本机运行，素材不会上传。': 'The server first downloads a model (about 178 MB), once for everybody. It then runs in your browser.',
  '当前环境不支持安全的媒体哈希': 'This browser cannot check media files at this address. Open the address of your server that begins with https://.',
  '导出时内存不足。请关闭其他程序、缩短导出范围或降低分辨率后重试；若仍失败，重启应用后再试。':
    'The server ran out of memory. Try again while nobody else exports, with a shorter range or a lower resolution.',
  '本机连不上该服务（可能需代理）': 'the server cannot reach the service; it may need a proxy',
  '本机连不上该服务（可能需代理），不代表 Key 错误': 'the server cannot reach the service; it may need a proxy. The key itself may be fine',
  '尚未填写代理地址，且未检测到系统代理环境变量': 'No proxy address is entered, and the server has none in its configuration',
  '请在 本地模型 → 本地转写 下载（缓存目录 {path}）': 'download one under Local models → Local transcription',
  '{provider} is not configured. Set {key} in .env.local or 设置面板.': '{provider} is not set up. Enter {key} in Settings.',
  '保存在本机，可跨工程使用。': 'Kept on the server for you. You can use it in all your projects.',
  '本机的商品、组合与图片将被删除。已填入工程的内容保留。': 'The product, its sets and photos are deleted from the server. What projects already use stays.',
  '无法读取或保存资料，请检查本地存储空间。': 'Your products cannot be read or saved. Check the connection to the server.',
  '仅检查本地配置，不调用付费接口。': 'Only checks the settings. It makes no paid request.',
  '无法读取配置（dev 服务未就绪？）': 'The settings cannot be loaded. Check the connection to the server, then open this window again.',
  '本地模型（免费 · 离线）': 'Local model (free, in your browser)',
  '转写在本机完成：免费、离线、素材不出本机。模型需先下载，下载与删除在 本地模型 → 本地转写 页（点下方按钮前往）。自动选择设备优势后端：WebGPU 不可用时回退 CPU。本地转写不含说话人分离（全部归为同一位说话人）。':
    'The transcription runs in your browser: free, and no AI service gets the audio. The server downloads the model first, once for everybody. The button below opens the page for that. It is fastest in a browser with WebGPU, and slower without. It does not tell speakers apart.',
  '云端隔离 Linux 沙箱，不触碰本机文件。Agent 用它跑 run_code：ffprobe 探测素材时长 / 尺寸编码、ffmpeg 转码 / 抽帧 / 加工音视频、执行 node / python 技能脚本，结果回传后由本地工具应用到时间线。未配置只影响这些工具，剪辑与预览不受影响。':
    'A separate Linux computer in the cloud, away from the files of your server. The Agent runs code there: ffprobe to measure media, ffmpeg to convert it or take frames, and scripts of skills in node or python. The results come back to the timeline. Without it only these tools are missing. Editing and preview work as usual.',
  '素材进入媒体池后是否立即转写。本地 Whisper 免费且在本机运行；云端付费供应商建议保持关闭或手动转写。':
    'Whether media is transcribed as soon as somebody adds it. The local model is free and runs in the browser that adds the media. Providers in the cloud cost money, so better start those by hand.',
  '仅本地引擎（免费）': 'Only in the browser (free)',
  '国内网络访问海外模型（Gemini / OpenAI / Anthropic / Mistral 等）失败时，可在此填写本地代理地址（如 http://127.0.0.1:7890）。留空则使用系统环境变量（HTTPS_PROXY / HTTP_PROXY）。生效范围：Agent 模型、AI 生成、模型下载、R2 云同步。':
    'For a server that cannot reach the AI services directly. Enter the address of a proxy that the server can reach, such as http://192.168.1.10:7890. 127.0.0.1 would mean the server itself, not your computer. Leave it empty when the server needs none. It applies to the models of the Agent, AI generation and the download of models.',
  '本地转写、节拍与音乐分析、画面语义搜索。模型按需安装，数据不出本机。':
    'Transcription, analysis of beats and music, and search by what a picture shows. The server downloads each model once, for everybody. The models then run in the browser of whoever uses them, and no AI service gets the media.',
  '使用 GitHub Copilot 订阅：官方 Copilot CLI 管理登录与凭据（终端运行 copilot login），OpenChatCut 通过 Copilot SDK 直接驱动编辑工具，不会读取或显示凭据。会话状态隔离在 ~/.openchatcut/copilot，不影响你自己的 ~/.copilot。':
    'Use a GitHub Copilot subscription. Copilot is already on the server. You sign in once with its own program, in a terminal of the server. This app never sees your password or token. The chat of every administrator then uses this account.',
  '正在读取本机 Copilot 运行时状态。': 'Asking Copilot on the server.',
  '安装后重试：npm i -g @github/copilot（或 brew install copilot）。':
    'This server came without Copilot. Whoever runs the server can install it there: npm i -g @github/copilot',
  '在终端运行 copilot update 后重试。': 'Copilot comes with the server. Update the server to get a newer one.',
  '在终端运行 copilot login 完成登录后点击刷新。':
    'Run copilot login in a terminal of the server. Open the link it shows, enter the code and sign in. Then click “Refresh status”.',
  '请确认开发服务正在运行后重试。': 'Try again in a moment. If it stays like this, restart the server.',
  '无法连接 Copilot 服务，请确认开发服务正在运行。': 'The server does not answer about Copilot. Check the connection to the server.',
  '本地模型按需安装，索引、转写和分析都在本机完成。': 'The server downloads a model when you ask for it, once for everybody. Then it runs in your browser.',
  '按画面内容搜索素材的本地向量模型（约 178MB）。模型在本机运行，素材不会上传。': 'Finds media by what it shows (about 178 MB). It runs in your browser, and no AI service gets your media.',
  '模型按需下载到本机，不随应用打包。首次使用或下载模型时自动加速下载。':
    'Models are downloaded to the server when you ask for it, once for everybody. Your browser loads the model from there.',
  '模型不会自动安装。安装后，节拍与音乐语义分析只在本机运行。': 'No model is downloaded unasked. The analysis then runs in your browser only.',
  '本地分析节拍、下拍、速度、拍号与节拍能量。': 'Finds beats, downbeats, tempo, meter and the energy of the beats.',
  '在本机生成音乐语义向量，用于检索与相似度匹配。': 'Describes music by its meaning, to search for it and to find similar pieces.',
  '选择一个本机视频片段后进行运动跟踪': 'Select a video clip to use motion tracking',
  '本机分析，不上传素材': 'The server and your browser do this. No other service gets the media.',
  '场景检测只支持已经保存到本机素材库的视频': 'Scene detection needs a video whose upload has finished',
  '本地转写模型 {model} 尚未下载：桌面引擎需要的 whisper.cpp 模型文件（GGML）和浏览器引擎需要的 ONNX 模型文件都未就绪。请到 设置 → 本地模型 → 本地转写 下载该模型后再试。':
    'The transcription model {model} is not downloaded. Get it under Settings → Local models → Local transcription, then try again.',
  '本地转写模型 {model} 的浏览器引擎文件（ONNX）未下载完整或校验失败。请到 设置 → 本地模型 → 本地转写 下载该模型后再试。':
    'The transcription model {model} is not completely on the server, or a file of it is damaged. Download it again under Settings → Local models → Local transcription.',
  '本地转写模型 {model} 超出了浏览器引擎（wasm）的内存上限。请到 设置 → 本地模型 → 本地转写 改选更小的模型（Base / Small），或改用桌面版，由没有此限制的 whisper.cpp 原生运行。':
    'The transcription model {model} needs more memory than this browser has. Choose a smaller model (Base or Small) under Settings → Local models → Local transcription, or a provider in the cloud.',
  '多语言词级转写 · 本地模型 · 该轨共 {n} 段会逐段转写（免费、离线、素材不出本机）。转写后可点词删减（删词=剪音频）。':
    'Your browser writes down every word, in many languages. It goes through all {n} clips on this track one by one, for free, and no AI service gets the audio. Then click words to cut them: deleting a word cuts the audio.',
  '内置 Agent 可使用 Anthropic API Key，也可以在下方「Anthropic · Claude Code」页用 Claude 订阅登录（无需 API Key）。独立运行的 Claude Code 会话也可以通过「外部 Agent 接入 (MCP)」驱动 OpenChatCut。':
    'Enter an Anthropic API key here. If you have a Claude subscription, use the page “Anthropic · Claude Code” instead. It needs no key.',
  '使用 xAI 订阅会话（SuperGrok / X Premium+，优先）或 LLM_XAI_API_KEY 生成图片。文生图：最多 4 张，1K / 2K。':
    'Makes pictures with the xAI API key from the page “xAI” under Agent models. Text to image: up to 4 pictures, 1K / 2K.',
  '使用 xAI 订阅会话（SuperGrok / X Premium+，优先）或 LLM_XAI_API_KEY 生成视频。文生视频：1–15 秒，自带音轨，480p / 720p / 1080p。':
    'Makes videos with the xAI API key from the page “xAI” under Agent models. Text to video: 1–15 seconds, with sound, 480p / 720p / 1080p.',
  '例如 http://127.0.0.1:7890': 'e.g. http://192.168.1.10:7890',
  '启用后，Agent 的删除静音用本机 Silero VAD 判定语音区间，只删除确认无人说话的片段；关闭时不执行删除。模型随应用内置，无需下载。':
    'When this is on, the Agent removes silence. A model in your browser finds where somebody speaks, and only parts without speech are deleted. When it is off, no silence is deleted. The model is already on the server.',
};

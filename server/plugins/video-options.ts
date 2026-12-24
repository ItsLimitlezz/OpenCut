// The settings of the video providers, read from the key store at each use.
import { getKey } from '../keystore.ts';

export interface VideoOptions {
  seedanceBaseUrl: string;
  seedanceApiKey: string;
  seedanceModel: string;
  klingBaseUrl: string;
  klingApiKey: string;
  klingModel: string;
  minimaxBaseUrl: string;
  minimaxApiKey: string;
  minimaxModel: string;
  byteplusBaseUrl: string;
  byteplusApiKey: string;
  byteplusModel: string;
  xaiBaseUrl: string;
  xaiApiKey: string;
  xaiVideoModel: string;
  ofoxBaseUrl: string;
  ofoxApiKey: string;
  ofoxVideoModel: string;
  agnesBaseUrl: string;
  agnesApiKey: string;
  agnesVideoModel: string;
  geminiBaseUrl: string;
  geminiApiKey: string;
  geminiOmniVideoModel: string;
  /** Fal's client repeats a request whose answer was lost, which can pay twice. True stops that. */
  sendOnce?: boolean;
}

export const videoOptions: VideoOptions = {
  get seedanceBaseUrl() {
    return (
      getKey('SEEDANCE_BASE_URL') ||
      'https://ark.cn-beijing.volces.com/api/v3'
    );
  },
  get seedanceApiKey() {
    return getKey('SEEDANCE_API_KEY');
  },
  get seedanceModel() {
    return getKey('SEEDANCE_VIDEO_MODEL') || 'doubao-seedance-2-0-260128';
  },
  get klingBaseUrl() {
    return getKey('KLING_BASE_URL') || 'https://api-singapore.klingai.com';
  },
  get klingApiKey() {
    return getKey('KLING_API_KEY');
  },
  get klingModel() {
    return getKey('KLING_VIDEO_MODEL') || 'kling-v3-omni';
  },
  get minimaxBaseUrl() {
    return getKey('MINIMAX_BASE_URL') || 'https://api.minimaxi.com';
  },
  get minimaxApiKey() {
    return getKey('MINIMAX_API_KEY');
  },
  get minimaxModel() {
    return getKey('MINIMAX_VIDEO_MODEL') || 'MiniMax-Hailuo-02';
  },
  get byteplusBaseUrl() {
    return getKey('BYTEPLUS_BASE_URL') || 'https://ark.ap-southeast.bytepluses.com/api/v3';
  },
  get byteplusApiKey() {
    return getKey('BYTEPLUS_API_KEY');
  },
  get xaiBaseUrl() {
    return getKey('LLM_XAI_BASE_URL') || 'https://api.x.ai/v1';
  },
  get xaiApiKey() {
    return getKey('LLM_XAI_API_KEY');
  },
  get xaiVideoModel() {
    return getKey('XAI_VIDEO_MODEL') || 'grok-imagine-video-1.5';
  },
  get ofoxBaseUrl() {
    return getKey('LLM_OFOX_BASE_URL') || 'https://api.ofox.ai/v1';
  },
  get ofoxApiKey() {
    return getKey('LLM_OFOX_API_KEY');
  },
  get ofoxVideoModel() {
    return getKey('OFOX_VIDEO_MODEL') || 'bytedance/seedance-2.0-fast';
  },
  get agnesBaseUrl() {
    return getKey('AGNES_VIDEO_BASE_URL') || 'https://apihub.agnes-ai.com/v1';
  },
  get agnesApiKey() {
    return getKey('AGNES_VIDEO_API_KEY');
  },
  get agnesVideoModel() {
    return getKey('AGNES_VIDEO_MODEL') || 'agnes-video-2.5-flash';
  },
  get geminiBaseUrl() {
    return (
      getKey('GEMINI_BASE_URL') ||
      'https://generativelanguage.googleapis.com'
    );
  },
  get geminiApiKey() {
    return getKey('GEMINI_API_KEY');
  },
  get geminiOmniVideoModel() {
    return getKey('GEMINI_OMNI_VIDEO_MODEL') || 'gemini-omni-1.2-flash';
  },
  get byteplusModel() {
    return getKey('BYTEPLUS_VIDEO_MODEL') || 'seedance-1-5-pro-251215';
  },
};

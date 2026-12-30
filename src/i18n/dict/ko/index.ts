// KO dictionary assembly, split by the same fields as dict/en. Untranslated
// entries fall back to English, then to the Chinese original.
import agentRuns from './agentRuns';
import audio from './audio';
import captions from './captions';
import chat from './chat';
import components from './components';
import editor from './editor';
import exportPanel from './exportPanel';
import fx from './fx';
import hostedSession from './hostedSession';
import serverPrograms from './serverPrograms';
import serverStart from './serverStart';
import handheld from './handheld';
import library from './library';
import media from './media';
import review from './review';
import settings from './settings';
import timeline from './timeline';
import hostedExports from './hostedExports';
import hostedCleanup from './hostedCleanup';
import hostedAgents from './hostedAgents';
import hostedFolders from './hostedFolders';
import hostedStorage from './hostedStorage';
import hostedImport from './hostedImport';
import hostedTransfer from './hostedTransfer';
import serverConnection from './serverConnection';
import linkImport from './linkImport';
import recording from './recording';
import topbar from './topbar';
import transcript from './transcript';

export const KO: Record<string, string> = Object.assign(
  {}, hostedSession, serverPrograms, serverStart,
  agentRuns, audio, captions, chat, components, editor, exportPanel, fx,
  handheld, library, media, review, settings, timeline, topbar, transcript, hostedFolders, hostedStorage, hostedTransfer, serverConnection,
  hostedExports,
  hostedCleanup,
  hostedImport,
  hostedAgents,
  linkImport,
  recording,
);

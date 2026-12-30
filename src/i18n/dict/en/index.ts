// EN dictionary assembly (single source of truth): files are divided into fields, key=Chinese original text, value=English.
// Each field file is filled exclusively by the corresponding scanning and swapping work line and does not touch each other to avoid merge conflicts.
import agentRuns from './agentRuns';
import audio from './audio';
import captions from './captions';
import catalog from './catalog';
import chat from './chat';
import components from './components';
import editor from './editor';
import exportPanel from './exportPanel';
import fx from './fx';
import generate from './generate';
import hostedSession from './hostedSession';
import serverPrograms from './serverPrograms';
import serverStart from './serverStart';
import handheld from './handheld';
import library from './library';
import media from './media';
import messages from './messages';
import products from './products';
import progress from './progress';
import review from './review';
import script from './script';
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
import toolErrors from './toolErrors';
import topbar from './topbar';
import transcript from './transcript';

export const EN: Record<string, string> = Object.assign(
  {}, hostedSession, serverPrograms, serverStart,
  agentRuns, audio, captions, catalog, chat, components, editor, exportPanel, fx, generate,
  handheld, library, media, messages, products, progress, review, script, settings, timeline, toolErrors, topbar, transcript,
  hostedFolders, hostedStorage, hostedTransfer, serverConnection,
  hostedExports,
  hostedCleanup,
  hostedImport,
  hostedAgents,
  linkImport,
  recording,
);

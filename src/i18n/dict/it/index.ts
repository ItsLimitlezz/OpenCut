// IT dictionary assembly. Italian can fall back to English for entries that
// have not been translated yet, so contributors can land focused updates.
import components from './components';
import captions from './captions';
import hostedSession from './hostedSession';
import serverPrograms from './serverPrograms';
import serverStart from './serverStart';
import handheld from './handheld';
import connection from './connection';
import localModels from './localModels';
import mcpGuide from './mcpGuide';
import media from './media';
import settings from './settings';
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

export const IT: Record<string, string> = Object.assign(
  {}, hostedSession, serverPrograms, serverStart,
  captions, components, connection, handheld, localModels, media, settings, mcpGuide, topbar, transcript, hostedFolders, hostedStorage, hostedTransfer, serverConnection,
  hostedExports,
  hostedCleanup,
  hostedImport,
  hostedAgents,
  linkImport,
  recording,
);

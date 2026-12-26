// The name that people see. What programs use stays "openchatcut": the command `occ`, the folder ~/.openchatcut,
// environment variables, the MCP server and file formats, so that existing libraries and agents go on working.
export const APP_NAME = 'CTD Edit Studio';
/** The project that this one is built on. Texts and their translations are written with its name. */
const BUILT_ON = 'OpenChatCut';
export const REPOSITORY_URL = 'https://github.com/ItsLimitlezz/ctd-edit-studio';

/** A text with the name of this app in it. */
export const branded = (text: string): string => text.replaceAll(BUILT_ON, APP_NAME);

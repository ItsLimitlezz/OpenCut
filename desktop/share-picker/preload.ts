import { contextBridge, ipcRenderer } from 'electron';
import { PICKER_CHANNELS, type SharePickerBridge } from './contract.ts';

const bridge: SharePickerBridge = {
  describe: () => ipcRenderer.invoke(PICKER_CHANNELS.describe),
  list: () => ipcRenderer.invoke(PICKER_CHANNELS.list),
  choose: (id, withSound) => ipcRenderer.send(PICKER_CHANNELS.choose, id, withSound),
  cancel: () => ipcRenderer.send(PICKER_CHANNELS.cancel),
};
contextBridge.exposeInMainWorld('sharePicker', bridge);

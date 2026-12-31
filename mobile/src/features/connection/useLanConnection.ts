import { useEffect, useState, useSyncExternalStore } from 'react';
import { createStoredConnection } from './connection';

export function useLanConnection() {
  const [connection] = useState(createStoredConnection);
  const state = useSyncExternalStore(connection.subscribe, connection.getSnapshot, connection.getSnapshot);
  useEffect(() => {
    void connection.connect();
    const online = () => {
      const { status } = connection.getSnapshot();
      if (status === 'connected' || status === 'reconnecting') void connection.connect();
    };
    const resume = () => { if (document.visibilityState === 'visible') online(); };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', online);
    return () => {
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('online', online);
      connection.disconnect();
    };
  }, [connection]);
  return { ...state, getSnapshot: connection.getSnapshot, pair: connection.pair, connect: connection.connect, disconnect: connection.disconnect, forget: connection.forget,
    loadOlderChat: connection.loadOlderChat, refreshSessions: connection.refreshSessions, selectSession: connection.selectSession, enterStandby: connection.enterStandby,
    deleteRun: connection.deleteRun, startNewSession: connection.startNewSession, startGoal: connection.startGoal,
    send: connection.send, reply: connection.reply, stop: connection.stop,
    uploadAttachment: connection.uploadAttachment, fetchAttachmentBlob: connection.fetchAttachmentBlob,
    stopMinion: connection.stopMinion, retryMinion: connection.retryMinion, compactMinion: connection.compactMinion,
    readArtifact: connection.readArtifact, readDiff: connection.readDiff, listFiles: connection.listFiles,
    listModelProfiles: connection.listModelProfiles, getModelProfileRaw: connection.getModelProfileRaw,
    switchModelProfile: connection.switchModelProfile, saveModelProfile: connection.saveModelProfile,
    deleteModelProfile: connection.deleteModelProfile, fetchRemoteModels: connection.fetchRemoteModels,
    getLimitsConfig: connection.getLimitsConfig, updateLimitsConfig: connection.updateLimitsConfig,
    getCompactConfig: connection.getCompactConfig, updateCompactConfig: connection.updateCompactConfig,
    getResourceStatus: connection.getResourceStatus, toggleResource: connection.toggleResource,
    reloadResources: connection.reloadResources, checkForUpdates: connection.checkForUpdates };
}
export type LanConnectionModel = ReturnType<typeof useLanConnection>;

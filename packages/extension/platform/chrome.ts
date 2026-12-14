import { builtInModelOf } from "./built-in-model";
import { pageFrames } from "./frames";
import { storageChangesOf } from "./storage-changes";
import type { ActiveTab, MessageHandler, Platform, StorageChange } from "./types";

const CHROME_STORE_REVIEW_URL = "https://chromewebstore.google.com/detail/offline-autofill-local-ai/fpcckjgllpobolhfemleonjoidnkbkpb/reviews";

export const platform: Platform = {
  name: "chrome",
  version: chrome.runtime.getManifest().version,
  storeReviewUrl: CHROME_STORE_REVIEW_URL,

  // The Prompt API's LanguageModel global exists in the service worker and
  // in extension pages from Chrome 138; an older Chrome has no global and
  // reports the model as unavailable. Looked up only when the model is used.
  builtInModel: builtInModelOf(() => (typeof LanguageModel === "undefined" ? undefined : LanguageModel)),

  async getSetting<T>(key: string, fallback: T): Promise<T> {
    const stored = await chrome.storage.local.get(key);
    return (stored[key] as T | undefined) ?? fallback;
  },

  async setSetting<T>(key: string, value: T): Promise<void> {
    await chrome.storage.local.set({ [key]: value });
  },

  async removeSetting(key: string): Promise<void> {
    await chrome.storage.local.remove(key);
  },

  async settingKeys(): Promise<string[]> {
    // getKeys is newer than the minimum version (Chrome 130); before it, every value is read to list the keys.
    const local = chrome.storage.local;
    if (typeof local.getKeys === "function") {
      return local.getKeys();
    }
    return Object.keys(await local.get(null));
  },

  // storage.session keeps its default access level (trusted extension
  // contexts only): content scripts never see the unlocked vault key.
  async getSessionValue<T>(key: string, fallback: T): Promise<T> {
    const stored = await chrome.storage.session.get(key);
    return (stored[key] as T | undefined) ?? fallback;
  },

  async setSessionValue<T>(key: string, value: T): Promise<void> {
    await chrome.storage.session.set({ [key]: value });
  },

  async removeSessionValue(key: string): Promise<void> {
    await chrome.storage.session.remove(key);
  },

  onStorageChanged(keys: readonly string[], handler: (changes: StorageChange[]) => void): void {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      const watched = storageChangesOf(changes, areaName, keys);
      if (watched.length > 0) {
        handler(watched);
      }
    });
  },

  sendMessage(message: unknown): Promise<unknown> {
    return chrome.runtime.sendMessage(message);
  },

  sendTabMessage(tabId: number, message: unknown, frameId: number): Promise<unknown> {
    return chrome.tabs.sendMessage(tabId, message, { frameId });
  },

  onMessage(handler: MessageHandler): void {
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      const result = handler(message, sender.tab?.id);
      if (result === undefined) {
        return false;
      }
      result.then(sendResponse, (error: unknown) => {
        console.error("[offline-autofill] message handler failed", error);
        sendResponse(undefined);
      });
      // Keep the response channel open for the async handler.
      return true;
    });
  },

  async getActiveTab(): Promise<ActiveTab | undefined> {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tab?.id === undefined) {
      return undefined;
    }
    return { id: tab.id, complete: tab.status === "complete" };
  },

  async listFrames(tabId: number): Promise<number[]> {
    let frames: chrome.webNavigation.GetAllFrameResultDetails[] | null = null;
    try {
      frames = await chrome.webNavigation.getAllFrames({ tabId });
    } catch (error) {
      console.error("[offline-autofill] listing frames failed", error);
    }
    return pageFrames(frames ?? []);
  },

  async injectContentScript(tabId: number, frameId: number): Promise<void> {
    await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, files: ["content.js"] });
  },

  initPanelBehavior(): void {
    chrome.sidePanel
      .setPanelBehavior({ openPanelOnActionClick: true })
      .catch((error: unknown) => console.error("[offline-autofill] sidePanel behavior failed", error));
  },
};


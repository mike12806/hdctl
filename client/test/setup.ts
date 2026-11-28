import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, vi } from "vitest";
import { resetKumaLive } from "../src/kumaLive";
import { FakeWebSocket } from "./fakeWebSocket";

// jsdom has no modal <dialog>: open and close are enough for the sheets and confirmations.
HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
  this.open = true;
};
HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
  this.open = false;
};

// No test opens a real WebSocket: the Kuma feed goes through a fake each test drives.
beforeEach(() => {
  try {
    localStorage.clear();
  } catch {
    // no storage: nothing kept between tests anyway
  }
  FakeWebSocket.all = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
});

afterEach(() => {
  cleanup();
  resetKumaLive();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

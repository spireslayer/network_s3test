// Quick resume marker SW (zero fetch handler -> 0 ms network overhead).
// Normal reload & reopened tab stay controlled; Cmd+Shift+R bypasses SW -> fresh start.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

import { EventEmitter } from "events";

declare global {
  // eslint-disable-next-line no-var
  var __checkpointBus: EventEmitter | undefined;
}

export const bus = global.__checkpointBus ?? new EventEmitter();
bus.setMaxListeners(0);
if (!global.__checkpointBus) global.__checkpointBus = bus;

export function publishEvent(kind: "tag_event" | "alert", payload: any) {
  bus.emit("update", { kind, payload });
}

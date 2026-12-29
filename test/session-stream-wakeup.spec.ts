import { SessionsService } from "../src/sessions/sessions.service";
import { SessionEventsService } from "../src/sessions/session-events.service";

describe("committed event stream wakeups", () => {
  afterEach(() => jest.useRealTimers());
  it("keeps channels only while subscribers are listening", () => {
    const bus = new SessionEventsService();
    const wake = { id: 1, type: "item.updated", data: null };
    bus.publish("unobserved", wake);
    const stream = bus.stream("active");
    const listener = jest.fn();
    const first = stream.subscribe();
    const second = stream.subscribe(listener);
    expect(bus["channels"].size).toBe(1);
    first.unsubscribe();
    bus.publish("active", wake);
    expect(listener).toHaveBeenCalledWith(wake);
    second.unsubscribe();
    expect(bus["channels"].size).toBe(0);
    const third = stream.subscribe(listener);
    bus.publish("active", wake);
    third.unsubscribe();
    expect(listener).toHaveBeenCalledTimes(2);
    expect(bus["channels"].size).toBe(0);
  });
  it("wakes immediately, replays from the last sequence, and detaches after unsubscribe", async () => {
    jest.useFakeTimers();
    const bus = new SessionEventsService();
    const history = jest
      .fn()
      .mockResolvedValueOnce({ events: [], hasMore: false })
      .mockResolvedValue({
        events: [
          {
            id: "e",
            sequence: 1,
            type: "item.updated",
            data: { output: "partial" },
          },
        ],
        hasMore: false,
      });
    const service = Object.assign(Object.create(SessionsService.prototype), {
      liveEvents: bus,
      history,
    }) as SessionsService;
    const seen: unknown[] = [];
    const subscription = service
      .stream("actor", "session", 0, Date.now() + 5000)
      .subscribe((event) => seen.push(event));
    await Promise.resolve();
    await Promise.resolve();
    bus.publish("session", { id: 1, type: "item.updated", data: null });
    await Promise.resolve();
    await Promise.resolve();
    expect(seen).toHaveLength(1);
    // The stream only reads events. Recomputing follow-up eligibility here
    // would recheck the entire assignment on every idle heartbeat.
    expect(history).toHaveBeenLastCalledWith(
      "actor",
      "session",
      0,
      100,
      undefined,
      false,
      true,
    );
    subscription.unsubscribe();
    bus.publish("session", { id: 2, type: "item.updated", data: null });
    await jest.advanceTimersByTimeAsync(1000);
    expect(history).toHaveBeenCalledTimes(2);
  });
});

import { Injectable } from "@nestjs/common";
import { Observable, Subject } from "rxjs";

export interface LiveSessionEvent {
  id: number;
  type: string;
  data: unknown;
}

@Injectable()
export class SessionEventsService {
  private readonly channels = new Map<string, Subject<LiveSessionEvent>>();
  stream(sessionId: string): Observable<LiveSessionEvent> {
    return new Observable((subscriber) => {
      let channel = this.channels.get(sessionId);
      if (!channel) {
        channel = new Subject();
        this.channels.set(sessionId, channel);
      }
      channel.subscribe(subscriber);
      return () => {
        if (!channel.observed) this.channels.delete(sessionId);
      };
    });
  }
  publish(sessionId: string, event: LiveSessionEvent) {
    this.channels.get(sessionId)?.next(event);
  }
}

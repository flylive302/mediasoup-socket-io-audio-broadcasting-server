import type { Server } from "socket.io";
import type { Redis } from "ioredis";
import type { WorkerManager } from "./infrastructure/worker.manager.js";
import type { RoomManager } from "./domains/room/roomManager.js";
import type { ClientManager } from "./client/clientManager.js";
import type { RateLimiter } from "./infrastructure/rateLimiter.js";
import type { GiftHandler } from "./domains/gift/giftHandler.js";
import type { LaravelClient } from "./integrations/laravelClient.js";
import type {
  AutoCloseService,
  AutoCloseJob,
} from "./domains/room/auto-close/index.js";
import type { SeatRepository } from "./domains/seat/seat.repository.js";
import type { PresenceTracker } from "./domains/room/presence-tracker.js";
import type { StatusCoalescer } from "./domains/room/status-coalescer.js";
import type { RoomModeService } from "./domains/room/mode/room-mode.service.js";
import type { BroadcastPublishController } from "./domains/broadcast/index.js";
import type { LivestreamHlsController } from "./domains/livestream-video/hls/index.js";
import type { UserSocketRepository } from "./integrations/laravel/user-socket.repository.js";
import type { UserRoomRepository } from "./integrations/laravel/user-room.repository.js";

import type { EventRouter } from "./integrations/laravel/event-router.js";
import type { CascadeCoordinator } from "./domains/cascade/cascade-coordinator.js";
import type { CascadeRelay } from "./domains/cascade/cascade-relay.js";
import type { RoomRegistry } from "./domains/room/room-registry.js";
import type { PresenceService } from "./domains/presence/index.js";


export interface AppContext {
  io: Server;
  /** Durable store — money queue, room/seat/block state, revocation, dedup. */
  redis: Redis;
  /** Cache store — rate limits, presence, socket mappings; may evict freely.
   *  Same instance as `redis` when no separate cache store is configured. */
  redisCache: Redis;
  workerManager: WorkerManager;
  roomManager: RoomManager;
  clientManager: ClientManager;
  rateLimiter: RateLimiter;
  giftHandler: GiftHandler;
  laravelClient: LaravelClient;
  statusCoalescer: StatusCoalescer;
  autoCloseService: AutoCloseService;
  autoCloseJob: AutoCloseJob;
  presenceTracker: PresenceTracker;
  roomModeService: RoomModeService;
  broadcastController: BroadcastPublishController;
  livestreamHls: LivestreamHlsController;
  seatRepository: SeatRepository;
  userSocketRepository: UserSocketRepository;
  userRoomRepository: UserRoomRepository;
  presenceService: PresenceService;

  eventRouter: EventRouter;
  cascadeCoordinator: CascadeCoordinator | null;
  cascadeRelay: CascadeRelay | null;
  roomRegistry: RoomRegistry | null;
}
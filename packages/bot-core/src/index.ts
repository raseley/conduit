/**
 * @conduit/bot-core
 *
 * The coordinator core and the single bridge between the Discord tier and the
 * Rust server. Owns paired servers/entities, maps high-level
 * operations and configuration to `@conduit/rustplus-client` calls and persisted
 * state, and fans `@conduit/fcm` pairings + client broadcasts into domain events
 * the discord adapter subscribes to. Depends only on `@conduit/rustplus-client`
 * and `@conduit/fcm` — NO Discord, NO Electron.
 */

export {
  AUTH_RENEWAL_MILESTONES_MS,
  authRenewalMilestone,
  BotCore,
  DEFAULT_PAIRING_TIMEOUT_MS,
  DEFAULT_STATE_LOCK_TIMEOUT_MS,
  nextAuthRenewalMilestoneAt,
  SERVER_OFFLINE_GRACE_MS,
  SWITCH_AUTO_DELAY_DEFAULT,
  SWITCH_AUTO_DELAY_MIN,
  SWITCH_AUTO_DELAY_MAX,
  SWITCH_GROUP_MAX_MEMBERS,
  SWITCH_GROUP_NAME_MAX,
  severityToPriority,
  type AuthRenewalNotice,
  type AuthTokenState,
  type BotCoreOptions,
  type BotCoreEventMap,
  type ClientFactory,
  type CredentialsChange,
  type DevicesCleared,
  type Logger,
  type PushoverMessage,
  type PushoverNotifier,
  type PushRecoveryOptions,
  type ServerConnectionStatus,
  type ServerStatus,
  type TimerProvider,
} from "./bot-core.js";

export {
  ALARM_FRAME_WINDOW_MS,
  ALARM_PUSH_HOLD_MS,
  ALARM_PUSH_LATE_MS,
  alarmPushLevel,
  FRAME_RECORD_KEEP_MS,
  FRAME_RECORD_MAX_INTERVALS,
  FrameRecord,
  isLatePush,
  strongestPushoverSeverity,
  type AlarmPushShown,
  type AlarmServerOfflineNotice,
  type AlarmServerRef,
  type AlarmWatchNotice,
} from "./alarms.js";

export {
  BotCoreError,
  PushRecoveryError,
  PushRecoveryStoppedError,
  StateError,
  ValidationError,
  type PushRecoveryFailure,
} from "./errors.js";

export { errorForLog, failureCode, failureForLog, type LoggedFailure } from "./log-error.js";

export {
  PUSH_AUTO_RECOVERY_INTERVAL_MS,
  PUSH_HELD_MS,
  PUSH_NOTICE_MIN_INTERVAL_MS,
  PUSH_OFFLINE_GRACE_MS,
  PUSH_RECOVERY_DWELL_MS,
  PUSH_RECOVERY_REGISTER_RETRY_MS,
  PUSH_RECOVERY_WRITE_RETRY_INITIAL_MS,
  PUSH_RECOVERY_WRITE_RETRY_MAX_MS,
  PUSH_REJECTIONS_FOR_RECOVERY,
  type PushActionCause,
  type PushHealth,
  type PushHealthLevel,
  type PushNotice,
} from "./push-health.js";

export {
  capPersistentIds,
  InMemoryStateStore,
  MAX_PERSISTENT_IDS,
  type StateStore,
} from "./store.js";

export {
  defaultAppConfig,
  type AlarmNotificationLevel,
  type AppConfig,
  type Capability,
  type DeviceClearCause,
  type LegacyPanelIds,
  type PairedEntity,
  type PairedServer,
  type ServerPanelIds,
  type PushoverConfig,
  type PushoverSeverity,
  type PushNoticeRecord,
  type PushRecoveryRecord,
  type RenewalReminderRecord,
  type RoleCapabilityMap,
  type StoredCredentials,
  type SwitchAutoAction,
  type SwitchGroup,
} from "./types.js";

// Re-export the domain types adapters render, so `@conduit/discord` consumes a
// single dependency surface (it never imports rustplus-client directly).
export type {
  EntityChange,
  EntityInfo,
  EntityItem,
  EntityType,
  GameTime,
  ServerInfo,
  TeamChatMessage,
  TeamInfo,
  TeamMember,
} from "@conduit/rustplus-client";

// The camera capture failure the adapter turns into user-facing copy.
export { CameraUnavailableError, type CameraUnavailableReason } from "@conduit/rustplus-client";

export type {
  AlarmNotification,
  DeathNotification,
  FcmCredentials,
  PairingNotification,
} from "@conduit/fcm";

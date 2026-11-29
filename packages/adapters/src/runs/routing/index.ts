// Fork (FORK.md 1.42): message routing, concurrent chat tasks, transient retry.

export type { SupersededRequest } from "../../messaging/bot-supersede.js";
export { cancelReplacedRequest, finishReplacedRequest } from "../../messaging/bot-supersede.js";
export { chatRunProgress } from "./chat-progress.js";
export {
  chatTaskBlock,
  chatTaskLine,
  countsAsChatTask,
  separateChatTasks,
} from "./chat-task-gate.js";
export type { QueueConfig } from "./queue-config.js";
export { queueConfig } from "./queue-config.js";
export type { MergeBasis } from "./queue-merge.js";
export { writeMergedBrief } from "./queue-merge.js";
export type { RoutingConfig } from "./routing-config.js";
export { routingConfig } from "./routing-config.js";
export { judgeMessageRoute, routingJudgeEndpoint } from "./routing-judge.js";

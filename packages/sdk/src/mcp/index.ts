export {
  createBandMcpBackend,
  getBandSdkMcpServerConfig,
} from "./backends";

export type {
  CreateBandMcpBackendOptions,
  BandMcpBackend,
  BandMcpBackendKind,
  BandMcpHttpOptions,
} from "./backends";

export type { McpConnectionClaim, McpConnectionResolver, McpConnectionScope } from "./connectionScope";

export {
  buildRoomScopedRegistrations,
  buildSingleContextRegistrations,
  successResult,
  errorResult,
} from "./registrations";

export type {
  McpToolRegistration,
  McpToolInputSchema,
  McpToolResult,
  BuildRegistrationsOptions,
} from "./registrations";

export { BandMcpServer } from "./server";
export type { BandMcpServerOptions } from "./server";
export { BandMcpSseServer } from "./sse";
export type { BandMcpSseServerOptions } from "./sse";
export { BandMcpStdioServer } from "./stdio";
export type { BandMcpStdioServerOptions, McpResourceSource } from "./stdio";

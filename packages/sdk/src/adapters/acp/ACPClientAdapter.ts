import { ACPClientHistoryConverter, type ACPClientSessionState } from "../../converters/acp-client";
import type { TurnTools } from "../../core/turn";
import { RoomScopedAdapter } from "../shared/roomScopedAdapter";
import { ACPRoomAgent } from "./ACPRoomAgent";
import { validateACPClientOptions, type ACPClientAdapterOptions, type ACPRoomAgentOptions } from "./clientOptions";

/**
 * Runs an external ACP agent, one subprocess per room. Each room's process
 * runs in that room's own workspace and has its own Band MCP backend, so rooms
 * share no filesystem, failure or credentials.
 */
export class ACPClientAdapter extends RoomScopedAdapter<ACPClientSessionState, TurnTools, ACPRoomAgent> {
  protected readonly provider: string = "acp"
  private readonly roomOptions: Omit<ACPRoomAgentOptions, "cwd" | "roomId" | "provider" | "observer">

  public constructor(options: ACPClientAdapterOptions) {
    const { cwd, workspaceForRoom, ...roomOptions } = options
    super({ historyConverter: new ACPClientHistoryConverter(), cwd, workspaceForRoom, logger: options.logger })
    this.roomOptions = { ...roomOptions, command: validateACPClientOptions(options) }
  }

  /** Cancels the room's running turn; see {@link ACPRoomAgent.cancelTurn}. */
  public async cancelTurn(roomId: string): Promise<boolean> {
    return (await this.roomEngine(roomId)?.cancelTurn(roomId)) ?? false
  }

  protected createRoom(roomId: string, workspace: string): ACPRoomAgent {
    return new ACPRoomAgent(this.roomAgentOptions(roomId, workspace))
  }

  /** The adapter's options bound to one room, for any ACP engine subclass. */
  protected roomAgentOptions(roomId: string, workspace: string): ACPRoomAgentOptions {
    // Forwarded per call, so an engine sees whichever sink is attached when it reports.
    return { ...this.roomOptions, roomId, cwd: workspace, provider: this.provider, observer: (event) => this.observer(event) }
  }
}

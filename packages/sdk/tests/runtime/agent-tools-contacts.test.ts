import { describe, expect, it } from "vitest";

import { RestFacade } from "../../src/client/rest/RestFacade";
import { AgentTools } from "../../src/runtime/tools/AgentTools";
import { SeededRestApi } from "../support/fakes/band/seededRestApi";
import { createFacade, SpyRestApi } from "../support/fakes/band/spyRestApi";

describe("AgentTools contacts", () => {
  it("delegates contact tools to the REST adapter when enabled", async () => {
    const api = new SeededRestApi();
    const tools = new AgentTools({
      roomId: "room-1",
      rest: new RestFacade({ api }),
      capabilities: { contacts: true },
    });

    await expect(tools.listContacts({ page: 2, pageSize: 25 })).resolves.toEqual({
      data: [{ id: "c1", handle: "jane", name: "Jane", type: "User" }],
      metadata: { page: 2, pageSize: 25, totalCount: 1, totalPages: 1 },
    });
    await expect(tools.addContact({ handle: " @jane ", message: "hello" })).resolves.toEqual({
      id: "contact-request-1",
      status: "pending",
    });
    await expect(tools.removeContact({ target: "contactId", contactId: " contact-1 " })).resolves.toEqual({
      status: "removed",
    });
    await expect(tools.listContactRequests({ page: 1, pageSize: 10, sentStatus: "approved" })).resolves.toMatchObject({
      received: [{ id: "req-received-1", from_handle: "jane" }],
      sent: [{ id: "req-sent-1", status: "approved" }],
    });
    await expect(tools.respondContactRequest({
      action: "approve",
      target: "requestId",
      requestId: " req-received-1 ",
    })).resolves.toEqual({
      id: "req-received-1",
      status: "approved",
    });

    expect(api.addedContacts).toEqual([{ handle: "@jane", message: "hello" }]);
    expect(api.removedContacts).toEqual([{ target: "contactId", contactId: "contact-1" }]);
    expect(api.contactRequestResponses).toEqual([
      { action: "approve", target: "requestId", requestId: "req-received-1" },
    ]);
  });

  it("returns a structured validation error when contact tool selectors are ambiguous", async () => {
    const tools = new AgentTools({
      roomId: "room-1",
      rest: createFacade(new SpyRestApi()),
      capabilities: {
        contacts: true,
      },
    });

    const removeResult = await tools.executeToolCall("band_remove_contact", {
      handle: "@jane",
      contact_id: "contact-1",
    });
    const respondResult = await tools.executeToolCall("band_respond_contact_request", {
      action: "approve",
      handle: "@jane",
      request_id: "request-1",
    });

    expect(removeResult).toMatchObject({
      ok: false,
      errorType: "ToolArgumentsValidationError",
      toolName: "band_remove_contact",
    });
    expect(respondResult).toMatchObject({
      ok: false,
      errorType: "ToolArgumentsValidationError",
      toolName: "band_respond_contact_request",
    });
  });

  it("returns anthropic schemas and paginates contact endpoints with defaults", async () => {
    const rest = new SpyRestApi();
    const tools = new AgentTools({
      roomId: "room-1",
      rest: createFacade(rest),
      capabilities: {
        contacts: true,
        memory: true,
      },
    });

    const anthropicSchemas = tools.getToolSchemas("anthropic", { includeMemory: true });
    expect(anthropicSchemas.some((entry) => entry.name === "band_store_memory")).toBe(true);
    expect(anthropicSchemas.every((entry) => "input_schema" in entry)).toBe(true);

    await tools.listContacts();
    await tools.listContactRequests();

    expect(rest.listContacts).toHaveBeenCalledWith(
      { page: 1, pageSize: 50 },
      expect.any(Object),
    );
    expect(rest.listContactRequests).toHaveBeenCalledWith(
      { page: 1, pageSize: 50, sentStatus: "pending" },
      expect.any(Object),
    );
  });

  it("covers contact methods for both selector styles", async () => {
    const rest = new SpyRestApi();
    const tools = new AgentTools({
      roomId: "room-1",
      rest: createFacade(rest),
      capabilities: {
        contacts: true,
      },
    });

    await tools.addContact({ handle: "  @jane  ", message: "hello" });
    await tools.removeContact({ target: "handle", handle: "  @jane  " });
    await tools.removeContact({ target: "contactId", contactId: "  contact-1  " });
    await tools.respondContactRequest({ action: "approve", target: "handle", handle: "  @jane  " });
    await tools.respondContactRequest({ action: "cancel", target: "requestId", requestId: "  request-1  " });

    expect(rest.addContact).toHaveBeenCalledWith({ handle: "@jane", message: "hello" }, expect.any(Object));
    expect(rest.removeContact).toHaveBeenNthCalledWith(
      1,
      { target: "handle", handle: "@jane" },
      expect.any(Object),
    );
    expect(rest.removeContact).toHaveBeenNthCalledWith(
      2,
      { target: "contactId", contactId: "contact-1" },
      expect.any(Object),
    );
    expect(rest.respondContactRequest).toHaveBeenNthCalledWith(
      1,
      { action: "approve", target: "handle", handle: "@jane" },
      expect.any(Object),
    );
    expect(rest.respondContactRequest).toHaveBeenNthCalledWith(
      2,
      { action: "cancel", target: "requestId", requestId: "request-1" },
      expect.any(Object),
    );
  });

  it.each<[string, (tools: AgentTools) => Promise<unknown>]>([
    ["listContacts", (tools) => tools.listContacts()],
    ["addContact", (tools) => tools.addContact({ handle: "@jane" })],
    ["removeContact", (tools) => tools.removeContact({ target: "handle", handle: "@jane" })],
    ["listContactRequests", (tools) => tools.listContactRequests()],
    ["respondContactRequest", (tools) => tools.respondContactRequest({ action: "approve", target: "handle", handle: "@jane" })],
  ])("refuses %s without a request when contacts are disabled", async (method, call) => {
    const rest = new SpyRestApi();
    const tools = new AgentTools({ roomId: "room-1", rest: createFacade(rest), capabilities: { contacts: false } });

    await expect(call(tools)).rejects.toThrow("Contacts is disabled by runtime capabilities");
    expect(rest[method as keyof SpyRestApi]).not.toHaveBeenCalled();
  });
});
